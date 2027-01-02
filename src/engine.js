// @ts-check
"use strict";
/**
 * The tool loop for one chat: send, run the calls the model makes, send their results, repeat.
 *
 * No `vscode` here: everything the workspace does goes through a Host, so the loop is tested under
 * plain node with a fake host and a fake gateway. Everything the panel shows arrives as events.
 *
 * A chat is saved in the API's own shape (Solder only talks to tool-calling models):
 *   {role: "user", content, meta: {typed, chips}}
 *   {role: "assistant", content, tool_calls?, meta?: {incomplete?}}
 *   {role: "tool", tool_call_id, content, meta: {name, label, summary, failed, change?, stub?}}
 * Every call is answered by a tool message, even one that never ran, so the history always lines up.
 */

const crypto = require("node:crypto");
const { Cancelled, sessionId } = require("./gateway.js");
const { testFiles, testArgsProblem } = require("./test-runner.js");
const { validCommand, commandProblem, normalizeExplanation } = require("./command-runner.js");
const { ASK, BRAIN_TOOL_NAMES, BRAIN_TOOLS_SPEC, brainToolDefinitions, TESTS, testSystem, RUN, runSystem, READ_ONLY, SUBAGENT, COORDINATION, TEXTS, TOOLS, RESULTS, ASSIST, timeNote, toolDefinitions, assistText } = require("./prompt.js");
const { ASK_TOOL_NAME, MAX_CARDS, clipText, normalizeQuestion, canonicalKey, validateAnswer, formatToolOutput, buildRecord, validRecord, formatSummary, formatHistoryLine } = require("./asks.js");
const coordination = require("./coordination.js");
const { normalizeLockPath } = require("./runs.js");
const { automaticWorkers, scopesOverlap, delegateMode, MAX_REPORT_CHARS, WORKER_PROMPT_BUDGET } = require("./subagents.js");

/** Whether one tool call is non-mutating (delegate is read-only unless mode === "edit"; brain_page is read-only unless save/archive). @param {string} name @param {any} args */
function isReadOnlyCall(name, args) {
  if (name === ASK_TOOL_NAME) return true;
  if (name === "delegate") return delegateMode(args) !== "edit";
  if (name === "brain_page") return !["save", "archive"].includes(args?.action);
  if (name === "recall_history") return true;
  if (name === "queue_brain_maintenance") return false;
  return READ_ONLY.has(name);
}
const { beginBatch, endBatch, batchAlive } = require("./store.js");
const { laneOf } = require("./lanes.js");
const { IMAGE_TOKENS, IMAGE_TOKENS_LOW } = require("./images.js");
const { sessionPlan, holdSession, heldThroughCut, stoppedInSession, parseReply, promisesAction, visibleText, draftingRequests, decode, ALIASES, carryEstimate, wouldLeaveOut, pathsAsWritten, carryBudget,
  requestBlock } = require("./assist.js");

/** An Assist reply whose tool request can't be read is asked for again this many times, then the turn stops. */
const MAX_REPAIRS = 2;
// Refresh a saved worker instruction once, including mid-turn Resume.
const WORKER_RULES = 4;

const CHARS_PER_TOKEN = 4;
/** Within the chat, earlier turns' newest results stay whole up to about this many tokens… */
const KEEP_RESULTS_TOKENS = 12_000;
/** …and may run this far past it before the older ones are cut (small slack: cached prefixes aren't discounted). */
const TRIM_SLACK_TOKENS = 2_000;
/** Default auto-compaction thresholds: 225k when prompt caching is active (append-only prefix), 100k when uncached. */
const DEFAULT_COMPACT_AT_TOKENS = 100_000;
const CACHED_COMPACT_AT_TOKENS = 225_000;
/** Tool chats are uncapped by default (0 = unlimited); Assist chats and subagents keep their own limits. */
const DEFAULT_MAX_ROUNDS = 0;
const CACHED_MAX_ROUNDS = 0;
/** Live cache-discount detector thresholds: single complete reply vs multi-request stretch. */
const CHECK_CACHED = 10_000;
const CHECK_CACHED_SHARE = 0.2;
const STRETCH_CACHED = 20_000;
const STRETCH_TOKENS = 40_000;
/** One reply's results together: past this (in characters, scaled by the chat's token ratio), its other reads wait. */
const MAX_BATCH_RESULT_CHARS = 110_000;
/** Wider batch cap on Tool lane when prompt caching is active (fewer split-read round trips). */
const CACHED_BATCH_RESULT_CHARS = 180_000;
/** Assist-lane replies aren't billed per token, so a larger batch cap avoids extra WAF round trips. */
const ASSIST_BATCH_RESULT_CHARS = 240_000;
/** Compaction runs only when what it can summarise is at least this share of the limit. */
const MIN_COMPACT_SHARE = 0.15;
/**
 * After an automatic summary fails, the chat isn't summarised automatically again (on that model) until a new message
 * finds it grown by this share of the limit since, or COMPACT_RETRY_OVER past the limit, whichever comes first.
 */
const COMPACT_RETRY_GROWTH = 0.1;
/**
 * How far past the limit, as a share of it, a held chat can get before a new message tries again. Solder doesn't know
 * the model's context window: the limit is what it's set to work within, so a held chat isn't left to grow on towards
 * the window, however often its summaries failed. The summary request is no bigger than the chat (the cold one's
 * transcript is cut to under the limit, and the warm one leaves out the newest turns). The same summary, in the same
 * task, is tried again once the chat has grown by this share of the limit since it failed.
 */
const COMPACT_RETRY_OVER = 0.2;
/** How often the panel hears that a tool call is still being written. */
const DRAFTING_EVERY_MS = 400;
/** The most of /compact's "what to keep" that goes into the summary request. */
const MAX_FOCUS_CHARS = 500;
/** This task's results are cut only past this many times the compaction limit (a runaway task). Twice it: what a task read is what it works from, and cutting it mid-task (a long file read whole) made it read again. */
const IN_TASK_CEILING = 2;
/** No single result is longer than this (a read is capped lower; this catches everything else). */
const MAX_RESULT_CHARS = 40_000;
/** Wider single-result cap on Tool lane when prompt caching is active. */
const CACHED_RESULT_CHARS = 60_000;
/** Results this short are never cut. */
const STUB_MIN_CHARS = 1_200;
/**
 * One reply's calls all run, on either lane: this is a guard against a reply gone wrong (the same call written over
 * and over), not a limit a task meets. There was a limit (8, and 5 for changes before that), and it only cost steps:
 * for a refactor a model sends fifteen or twenty edits it already knows, and the ones past the limit were refused and
 * sent again, with the whole chat sent once more each time. What a reply's reads may bring back together is still
 * held to MAX_BATCH_RESULT_CHARS, and a change that fails still stops the calls after it.
 */
const MAX_BATCH = 50;
/**
 * Calls that only look, next to each other in a reply, run this many at a time: each waits on a disk, a language
 * server or a share, not on the others, so eight reads of a slow share took eight waits. Their results are still
 * recorded in the order the model asked. Not `problems`, which opens the file in the editor to have it checked.
 */
const READS_AT_ONCE = 8;
const TOGETHER = new Set(["read_file", "symbols", "search", "find_files", "changes"]);
/** Changes whose problems check waits for the reply's other changes, and is made once for them all (settleEdits). */
const GROUPED = new Set(["edit_file", "write_file"]);

/** A reply that read this many different files (and changed nothing) gets the cue to group the changes that follow. */
const GROUP_CUE_FILES = 3;
/** Shown (not sent to the model) when a reply's text reached the output limit: Resume carries on. */
const CUT_AT_LIMIT = "The reply reached the model's output limit before it ended. Resume asks it to carry on from there.";
const WRAP_UP_ROUNDS = 3;
// Let a model recover from a refusal. After three worker-only refusals,
// remove even a pinned tool and allow one reply to switch to direct work.
const WORKER_REFUSAL_LIMIT = 4;
const RETRY_DELAYS_MS = [2000];
/** Uncompacted Assist history past this many tokens offers a free summary before switching to a billed Tool model. */
const ASSIST_TO_TOOL_TOKENS = 15_000;
/** Higher Assist → Tool switch threshold when prompt caching is active (history is only paid uncached once to warm cache). */
const CACHED_ASSIST_TO_TOOL_TOKENS = 60_000;
/** Minimum prompt / prior cached tokens before flagging a sharp consecutive-step cache drop. */
const CACHE_DROP_MIN_PROMPT = 10_000;
const CACHE_DROP_MIN_PREV_CACHED = 4_000;
/** Un-warmed Assist carry-over history past this many tokens offers a summary to avoid slow cold-session bootstrap. */
const COLD_SESSION_TOKENS = 30_000;
/** The chat is named after these answers (Alloy's rhythm: a first guess, then a better one). */
const TITLE_AFTER = [1, 3];
const TITLE_EXCERPT_CHARS = 1_500;
const TITLE_TIMEOUT_MS = 90_000; // before the one resend of a failure the model may have seen

/** @param {string} text */
function estimate(text) {
  return Math.ceil((text || "").length / CHARS_PER_TOKEN);
}

/**
 * @typedef {{role: string, content: string, tool_calls?: any[], tool_call_id?: string, meta?: any}} Stored
 * @typedef {{id: string, title: string, created: number, updated: number, messages: Stored[],
 *            compaction: {through: number, summary: string} | null,
 *            workerBudget?: {used:number}, usage: {tokens: number, assistTokens?: number, subagentTokens?: number, requests?: number, prompt?: number, cached?: number, output?: number, thinking?: number, side?: number, by?: Record<string, number>},
 *            batchOwner?: {pid: number, id: string}, effort?: string, model?: string, agentsSeen?: string[], tokenRatio?: number, limitHit?: boolean,
 *            titleSource?: "auto" | "user", titledAt?: number}} Chat
 * @typedef {{output: string, summary: string, failed?: boolean, partial?: boolean, change?: any, changes?: any[], workerTokens?: number, worker?: string, observed?: any, keep?: string, ms?: number, invocation?: {command:string, cwd:string, repeat:boolean, kind?:"run"}}} ToolResult
 *   keep: text that rides with the output but isn't output (a folder's AGENTS.md): never cut away
 * @typedef {{
 *   systemPrompt(chat: Chat, step?:any): Promise<string>,
 *   assistContext?(chat: Chat, signal?:AbortSignal): Promise<any>,
 *   prepareTests?(chat:Chat, args:any): {command:string, cwd:string, allowed:boolean, execute(remember:boolean, signal:AbortSignal, current:()=>boolean):Promise<ToolResult>} | null,
 *   prepareCommand?(chat:Chat, args:any, reportProblem?:(code:string, detail?:string)=>void): {command:string, cwd:string, explanation?:string, allowed:boolean, repeatable:boolean,
 *     execute(remember:boolean, signal:AbortSignal, current:()=>boolean, delivery?:{approved:boolean, started:()=>void}):Promise<ToolResult>} | null,
 *   updateTitle?(id: string, apply: (target: Chat, current: () => boolean) => Promise<void>): Promise<void>,
 *   isRemoved?(id: string): boolean,
 *   reviewSystem?(chat: Chat, signal?:AbortSignal): Promise<string>,
 *   forgetWorkerViews?(chat:Chat):void,
 *   workerRoster?(chat:Chat, readOnly:boolean, prior?:Map<number,string>, view?:{valid?:()=>boolean}): string,
 *   workerRosterAsync?(chat:Chat, readOnly:boolean, prior?:Map<number,string>, view?:{valid?:(step?:any)=>boolean|Promise<boolean>}, step?:any):Promise<string>,
 *   canResumeWorker?(chat:Chat, args:any, evidence?:string[]): boolean,
 *   editScope?(paths: string[]): {logical:string[], normalized:string[]} | null,
 *   changePaths?(paths: string[]): string[],
 *   resolveScope?(paths: string[]): string[] | {error: string},
 *   approvalStamp?(name: string, args: any): string,
 *   runTool(name: string, args: any, ctx: {chat: Chat, signal: AbortSignal, callId: string, reason?: string | null, stamp?: string, waitedApproval?: boolean, deferRules?: boolean, mayStart?: () => boolean, exactScope?: import("./coordination.js").Scope & {model:string}, onChange?: (change: any, snapshot?: {before:string, after:string}) => Promise<void>, edit?: {group: string, more: boolean}}): Promise<ToolResult>,
 *   settleEdits?(group: string): Promise<{path: string, text: string, summary: string}[]>,
 *   needsApproval(name: string, args: any): string | null,
 *   needsApprovalAsync?(name: string, args: any): Promise<string | null> | undefined,
 *   prepareReads?(candidates?: any[], signal?: AbortSignal): Promise<(start: () => Promise<ToolResult>) => Promise<ToolResult>>,
 *   readUpperBound?(name: string, args: any, maxStepChars: number): number | undefined,
 *   commitRules?(chat: Chat, result: ToolResult, options?: {delivered?: boolean, staleRuleKeys?: Set<string>}): void,
 *   brain?: any,
 *   save(chat: Chat): Promise<void>,
 *   inspectChanges?(changes: any[], signal: AbortSignal): Promise<{content: string, image: any} | null>,
 *   imageUrl?(image: {file: string, name: string} | {visual: true, name: string}): string | null,
 * }} Host
 *   imageUrl: a stored attachment or this run's Preview frame as a data URL, or null when it's gone
 * @typedef {{model: string, effort?: string, compactAt: number, maxRounds: number, assistMaxRounds?: number, assistCarryTokens?: number, modelAllowed?: ((id: string) => boolean) | null,
 *            isSubagent?: boolean, interactive?: boolean, testRunner?: boolean, runOffered?: boolean, runEnabled?: boolean, readOnly?: boolean, assistTwinOf?: (model: string) => string, cacheDiscount?: string | null}} Settings
 *   assistTwinOf: a Tool model's Assist twin on offer ("" for none): it writes summaries and titles, free of the allowance
 *   readOnly: Solder's read-only mode: the tools that change files are neither offered nor run
 */

/**
 * A chat's last failed automatic summary: the range and model it was for, and how big the chat was (in tokens, as
 * estimated).
 * @typedef {{attempt: string, model: string, tokens: number}} CompactHold
 */

class Engine {
  /**
   * @param {{client: any, host: Host, settings: () => Settings, onEvent: (event: any) => void,
   *          retryDelays?: number[], now?: () => Date, compactHolds?: Map<string, CompactHold>}} options
   *   compactHolds: failed automatic summaries by chat, kept by whoever outlives this engine (the panel, across runs)
   */
  constructor({ client, host, settings, onEvent, retryDelays = RETRY_DELAYS_MS, now = () => new Date(), compactHolds = new Map() }) {
    this.client = client;
    this.compactHolds = compactHolds;
    this.host = host;
    this.settings = settings;
    this.emit = onEvent;
    this.retryDelays = retryDelays;
    this.now = now;
    /** @type {Map<string, (decision: {decision: string, note?: string, remember?: boolean, selected?: number[], text?: string}) => void>} */
    this.approvals = new Map();
    /** Durable checkpoint promises for active `ask_user` cards keyed by approval ID. @type {Map<string, Promise<{ok: boolean, error?: string}>>} */
    this.approvalSettled = new Map();
    /** Per-turn set of canonicalized skipped `ask_user` keys to suppress duplicate re-asks in the same turn. @type {Set<string>} */
    this.skippedQuestions = new Set();
    /** @type {{id:string, name:string} | undefined} */
    this.pendingExecution = undefined;
    /** While a command is queued, steering can interrupt the folder wait without stopping a running program.
     * @type {AbortController | undefined} */
    this.commandWait = undefined;
    /** @type {string[]} */
    this.steers = [];
    this.busy = false;
    /** @type {AbortController | null} */
    this.controller = null;
    /** Tokens the current answer has used, every billed reply counted (empty ones too). */
    this.answerTokens = 0;
    /** @type {import("./coordination.js").Grant | null} */
    this.coordinationGrant = null;
    this.refusedGroups = 0;
    /** @type {Map<string, Set<string>>} */
    this.previousScouts = new Map();
    /** @type {string[] | null} */
    this.planChips = null;
  }

  /** Count a reply's tokens (a failed one that was billed too) and show them. @param {Chat} chat @param {any} usage @param {any} credits */
  _spend(chat, usage, credits, free = false, side = false) {
    const used = usage?.total_tokens || ((usage?.prompt_tokens || 0) + (usage?.completion_tokens || 0));
    if (free) {
      // An Assist model's tokens aren't billed: counted apart, and not in what this chat has cost.
      chat.usage.assistTokens = (chat.usage.assistTokens || 0) + used;
      this.emit({ type: "usage", chat: chat.id, answer: this.answerTokens, total: chat.usage.tokens, prompt: 0, credits: credits || null, free: true });
      return;
    }
    this.answerTokens += used;
    chat.usage.tokens += used;
    // Where they went, for Copy diagnostics (tokenReport): summaries and titles apart from the task's own requests.
    const u = /** @type {any} */ (chat.usage);
    // A private worker reports every paid request to its parent. Even a
    // summary-only assignment is a run, without changing the context gauge.
    if (side && !this.settings().isSubagent) u.side = (u.side || 0) + used;
    else {
      u.requests = (u.requests || 0) + 1;
      u.prompt = (u.prompt || 0) + (usage?.prompt_tokens || 0);
      u.cached = (u.cached || 0) + cachedTokens(usage);
      u.output = (u.output || 0) + (usage?.completion_tokens || 0);
      u.thinking = (u.thinking || 0) + thinkingTokens(usage);
      const extraThinking = implicitThinkingTokens(usage);
      if (extraThinking) u.thinkingExtra = (u.thinkingExtra || 0) + extraThinking;
      // How big the chat is now, as the gateway counted it: the last request and its reply (shown as "in context").
      if (!side && usage?.prompt_tokens) u.context = usage.prompt_tokens + (usage.completion_tokens || 0);
    }
    this.emit({ type: "usage", chat: chat.id, answer: this.answerTokens, total: chat.usage.tokens,
      prompt: usage?.prompt_tokens || 0, used, cached: cachedTokens(usage), credits: credits || null });
  }

  /** A new, empty chat. */
  static newChat() {
    const now = Date.now();
    return { id: now.toString(36) + Math.random().toString(36).slice(2, 8), title: "New chat", created: now,
      updated: now, messages: [], compaction: null, usage: { tokens: 0 } };
  }

  /**
   * /fork: a copy of the chat to carry on in separately. Same history, summary, model and working folder; its own
   * id, title and token count. Its Undo buttons share the original's backups (Undo checks the file first).
   * @param {Chat} chat
   */
  static fork(chat) {
    if (batchAlive(chat.batchOwner)) throw new Error("Wait for the active batch to finish before forking.");
    const fresh = Engine.newChat();
    const copy = JSON.parse(JSON.stringify(chat));
    delete copy.batchOwner;
    const base = String(chat.title || "New chat").replace(/ \(fork\)$/, "");
    if (copy.assist) copy.assist = { lost: true, why: "fork", since: Date.now() };
    return { ...copy, id: fresh.id, created: fresh.created, updated: fresh.updated, usage: { tokens: 0 },
      title: `${base} (fork)`, titleSource: "user", forkedFrom: { id: chat.id, title: chat.title } };
  }

  /**
   * /compact: summarise the whole chat now, whatever its size; the next message starts from the summary.
   * @param {Chat} chat @param {string} [focus] what you want the summary to keep in particular
   * @param {{summariser?: string}} [options] optional free Assist model to try first when compacting a Tool chat
   * @returns {Promise<"done" | "nothing" | "failed" | "stopped">}
   */
  async compactNow(chat, focus = "", options = {}) {
    /** @type {"done" | "nothing" | "failed" | "stopped"} */
    let result = "stopped";
    await this._run(chat, async (signal) => {
      result = await this._compactIfDue(chat, signal, chat.messages.length, { force: true, focus, summariser: options.summariser });
    }, false);
    return result;
  }

  /**
   * Your message, then the loop until the model answers.
   * @param {Chat} chat @param {string} text what you typed
   * @param {{context?: string, chips?: string[], attachments?: any[], visualFrame?: {visual: true, name: string}, images?: {file: string, name: string, mime?: string, width?: number, height?: number}[],
   *          scratch?: string, typed?: string, readOnlyTurn?: boolean, effort?: string, direct?: boolean, coordinate?: "plan" | "review",
   *          coordinationContext?: string}} [extra]
   *   images: pasted or attached images, for a Tool model (each goes with this message, as the host's imageUrl gives it);
   *   readOnlyTurn: enforce read-only tools for this turn alone (e.g. /plan, /review). run and run_tests stay offered (the prefix holds) and are refused.
   *   effort: one-turn minimum reasoning_effort floor (honored when unlocked; never downgrades a higher chat effort)
   */
  async ask(chat, text, extra = {}) {
    // An explicit empty context means the parent alone has notices. Older
    // callers supply only context, which must still fit before the first call.
    const shared = extra.coordinationContext ?? extra.context ?? "";
    if (!extra.direct && extra.coordinate && !coordination.fits(text, shared)) {
      this.emit({ type: "error", chat: chat.id, message: coordination.tooLarge, resumable: false });
      return;
    }
    await this._run(chat, async (signal) => {
      // Saved first, so nothing that fails after this (compaction included) can lose what you typed.
      const chips = [...(extra.chips || [])];
      if (extra.direct) chips.unshift("Direct · no workers");
      else if (extra.coordinate) {
        const s = this.settings(), model = modelOf(chat, s);
        if (model && laneOf(model, s) === "tool" && !extra.readOnlyTurn && !s.readOnly && this.host.editScope
          && this._allowDelegate() && !extra.visualFrame && !extra.images?.length && (!s.modelAllowed || s.modelAllowed(model))) {
          this.coordinationGrant = { task: text, context: shared, model, review: extra.coordinate === "review" };
          chips.unshift(extra.coordinate === "review" ? "Coordinate · review requested" : "Coordinate · plan only");
          this.planChips = chips;
        } else chips.unshift("Direct · coordination unavailable");
      }
      const content = `${timeNote(this.now())}\n\n${this.coordinationGrant ? COORDINATION.task(text) : text}` + (extra.context ? `\n\n${extra.context}` : "");
      // What was attached is kept with the message too (its text is in the content): Edit puts it back above the box.
      chat.messages.push({ role: "user", content, meta: { typed: extra.typed ?? text, chips,
        ...(extra.attachments?.length ? { attachments: extra.attachments } : {}),
        ...(extra.images?.length ? { images: extra.images } : {}),
        ...(extra.visualFrame ? { visualFrame: extra.visualFrame } : {}),
        ...(extra.scratch ? { scratch: extra.scratch } : {}),
        ...(extra.readOnlyTurn ? { readOnlyTurn: true } : {}),
        ...(extra.direct ? { direct: true } : extra.coordinate ? { coordinated: true } : {}),
        ...(extra.effort ? { effort: effortOf(extra.effort) } : {}) } });
      delete chat.limitHit;
      if (chat.title === "New chat") chat.title = titleFrom(extra.typed ?? text);
      const turnIdx = chat.messages.length - 1;
      const meta = chat.messages[turnIdx].meta;
      this.emit({ type: "message", chat: chat.id });
      await this._save(chat);
      if (this.host.brain && !this.settings().isSubagent && !extra.visualFrame) {
        const recalled = await this.host.brain.recall(chat, turnIdx, extra.typed ?? text, { readOnlyTurn: !!extra.readOnlyTurn, signal });
        if (recalled?.receipt) {
          meta.brainRecall = recalled.receipt;
          await this._save(chat);
          this.emit({ type: "message", chat: chat.id });
        }
      }
    });
  }

  /** Carry on after a failure or a stop, from the last finished step. @param {Chat} chat */
  async resume(chat) {
    await this._run(chat, async (signal) => {
      if (!chat.messages.length) throw new Error("There's nothing to resume.");
      // As before any step: only earlier turns are summarised, never the task being resumed (summarising it lost the
      // model its place, and it read everything again).
      await this._compactIfDue(chat, signal, taskStart(chat), { imageUrl: image => this.host.imageUrl?.(image) ?? null });
      const last = chat.messages[chat.messages.length - 1];
      const summarisedAll = !!chat.compaction && chat.compaction.through >= chat.messages.length;
      // Results that say a step was stopped read like "the user said no": say plainly to run them again.
      let tail = chat.messages.length - 1;
      while (tail >= 0 && chat.messages[tail].role === "tool") tail--;
      const results = chat.messages.slice(tail + 1);
      const stoppedSteps = !results.some((m) => m.meta?.interrupted) && results.some((m) => m.content.startsWith(TEXTS.stoppedRunning) || m.content.startsWith(TEXTS.notRunStopped));
      // Stopped at the step limit: a call refused for it would otherwise read as still refused.
      const limited = !!chat.limitHit;
      delete chat.limitHit;
      if (last.role === "assistant" || summarisedAll || stoppedSteps || limited) {
        // It stopped mid-answer (or all of it is in the recap): ask it to carry on, since the history
        // can't end with its own turn.
        const note = limited ? TEXTS.resumeLimit(this._roundLimit(chat)) : stoppedSteps ? TEXTS.resumeStopped : TEXTS.resume;
        chat.messages.push({ role: "user", content: `${timeNote(this.now())}\n\n${note}`,
          meta: { typed: "Carry on", resume: true } });
        await this._save(chat);
        this.emit({ type: "message", chat: chat.id });
      }
    });
  }

  /** Stop the reply (a step that's running is stopped too; its result is kept). */
  stop() {
    this.controller?.abort();
    for (const resolve of this.approvals.values()) resolve({ decision: "decline" });
    this.approvals.clear();
  }

  /** Your answer to an approval or clarification card. @param {string} id @param {{decision: string, note?: string, remember?: boolean, selected?: number[], text?: string}} decision */
  decide(id, decision) {
    const resolve = this.approvals.get(id);
    if (resolve) { this.approvals.delete(id); resolve(decision); }
  }

  /** Wait for an active `ask_user` card's durable checkpoint to finish saving before acknowledging the UI. @param {string} id */
  waitSettled(id) {
    return this.approvalSettled.get(id) || null;
  }

  /** Whether an approval ID is currently awaiting a decision (not already mid-checkpoint). @param {string} id */
  hasPendingApproval(id) {
    return this.approvals.has(id);
  }

  /** A new message or changed permission supersedes an execution card without declining the task. */
  withdrawExecution(name = "") {
    const pending = this.pendingExecution;
    if (pending && (!name || name === pending.name)) this.decide(pending.id, { decision: "withdrawn" });
    if (!name || name === "run") this.commandWait?.abort();
  }

  /**
   * A message typed while it works: it goes with the next result (or, if there's no next step, as the next
   * message). `extra` holds what goes with it, such as a selection from the editor's menu, and `restore`: the
   * caller's own record of it, never sent, given back with it if it doesn't go.
   * @param {string} text @param {{context?: string, chips?: string[], restore?: any[]}} [extra]
   */
  steer(text, extra = {}) {
    if (!text.trim()) return;
    this.steers.push({ text: text.trim(), context: extra.context || "", chips: extra.chips || [], restore: extra.restore || [] });
    this.withdrawExecution();
    for (const id of this.approvals.keys()) this.decide(id, { decision: "withdrawn" });
  }

  /** Take back a queued message before it goes: all of it, or null. @param {number} index */
  takeBack(index) {
    return this.steers.splice(index, 1)[0] ?? null;
  }

  /** Take back a queued message before it goes. @param {number} index @returns {string} its text, or "" */
  unsteer(index) {
    return this.takeBack(index)?.text ?? "";
  }

  /** Queued messages as one: their texts, what goes with them, their chips, and the callers' records of them. */
  _queued() {
    return { text: this.steers.map((s) => s.text).join("\n\n"), context: this.steers.map((s) => s.context).filter(Boolean).join("\n\n"),
      chips: this.steers.flatMap((s) => s.chips), restore: this.steers.flatMap((s) => s.restore || []) };
  }

  _takeSteer() {
    this.coordinationGrant = null; // the original plan no longer covers the whole request
    this.previousScouts.clear();
    const { text, context, chips } = this._queued();
    this.steers = [];
    return { text, chips, content: TEXTS.steer(context ? `${text}\n\n${context}` : text) };
  }

  /** Record elapsed working time on the current turn's initiating user message once per run. @param {Chat} chat @param {number} ms */
  _recordWorked(chat, ms) {
    if (this._workedRecorded) return false;
    const at = taskStart(chat);
    const first = chat.messages[at];
    if (!first || first.role !== "user" || !(ms > 0)) return false;
    first.meta = { ...first.meta, worked: (Number(first.meta?.worked) || 0) + ms };
    this._workedRecorded = true;
    return true;
  }

  /**
   * Time a turn worked, added to its first message (`meta.worked`, in ms): a Resume or a carry-on is the same turn, so
   * its time adds to the same total. The panel shows it on the turn's row ("Worked for 10m 15s").
   * @param {Chat} chat @param {number} ms @param {boolean} [forceSave]
   */
  async _worked(chat, ms, forceSave = false) {
    const recorded = this._recordWorked(chat, ms);
    if (!recorded && !forceSave && (!this._workedRecorded || this._workedSaved)) return;
    await this._save(chat).then(() => { this._workedSaved = true; }).catch(() => {});
  }

  /**
   * Whether moving this chat to that model would leave the start of the conversation out: an Assist model that
   * doesn't hold it yet is sent it in one message, up to the carry-over budget. Null when nothing would be lost (a Tool
   * model is sent the whole chat, trimmed and summarised as ever). For the panel, to offer a summary first.
   * @param {Chat} chat @param {string} model
   */
  async leftOutBySwitch(chat, model) {
    const settings = this.settings();
    if (!model || laneOf(model, settings) !== "assist" || !chat.messages.length) return null;
    const context = (await this.host.assistContext?.(chat)) || { workspace: "" };
    return wouldLeaveOut(chat, model, settings, context, resultText);
  }

  /**
   * Whether switching this chat to `model` warrants offering a summary first:
   * - "overflow": target Assist model's carry-over would drop earlier messages (past assistCarryTokens);
   * - "cold-assist": target Assist model has no live session and carrying over the whole history is large (slow bootstrap);
   * - "assist-to-tool": moving an untrimmed Assist chat to a billed Tool model would resend its full history on every step.
   * Null when switching directly is fast and cheap (small chat, same model, Tool → Tool, or target already holds the session).
   * @param {Chat} chat @param {string} model
   * @returns {Promise<{kind: "overflow", tokens: number, budget: number, left: number, first: boolean}
   *   | {kind: "cold-assist", tokens: number, budget: number}
   *   | {kind: "assist-to-tool", tokens: number} | null>}
   */
  async switchAdvice(chat, model) {
    const settings = this.settings();
    const current = modelOf(chat, settings);
    if (!model || model === current || !chat.messages.length) return null;
    const fromLane = current ? laneOf(current, settings) : "";
    const toLane = laneOf(model, settings);
    const since = chat.compaction ? chat.compaction.through : 0;
    if (toLane === "assist") {
      const context = (await this.host.assistContext?.(chat)) || { workspace: "" };
      const est = carryEstimate(chat, model, settings, context, resultText);
      if (!est) return null;
      if (est.left) return { kind: "overflow", tokens: est.tokens, budget: est.budget, left: est.left, first: est.first };
      if (chat.messages.length > since && est.historyTokens >= COLD_SESSION_TOKENS) {
        return { kind: "cold-assist", tokens: est.historyTokens, budget: est.budget };
      }
      return null;
    }
    if (fromLane === "assist" && toLane === "tool") {
      if (chat.messages.length - since < 2) return null;
      const cur = taskStart(chat);
      const preservePrefix = settings.cacheDiscount === "on";
      const tokens = Math.round(chat.messages.slice(since).reduce((sum, m, idx) => sum + sizeOf(m, since + idx < cur && !preservePrefix), 0) * (chat.tokenRatio || 1));
      const threshold = preservePrefix ? CACHED_ASSIST_TO_TOOL_TOKENS : ASSIST_TO_TOOL_TOKENS;
      if (tokens >= threshold) return { kind: "assist-to-tool", tokens, cached: preservePrefix };
    }
    return null;
  }

  /** @param {Chat} chat @param {(signal: AbortSignal) => Promise<void>} start */
  async _run(chat, start, loop = true) {
    if (this.busy) throw new Error("Solder is already working on a reply.");
    if (batchAlive(chat.batchOwner)) throw new Error("Another window is still working on this batch.");
    this.busy = true;
    this.steers = [];
    this.skippedQuestions.clear();
    this.previousScouts.clear();
    const controller = this.controller = new AbortController();
    this.emit({ type: "busy", chat: chat.id, busy: true });
    this.answerTokens = 0;
    this.workerPromptTokens = 0;
    // How long this run works for, less the time it waits on you (an approval card): added to the turn's own record.
    this.refusedGroups = 0;
    const began = Date.now();
    this._runBegan = began;
    this._workedRecorded = false;
    this._workedSaved = false;
    this.waited = 0;
    let stopped = false;
    let failed = false;
    try {
      this._settle(chat, TEXTS.notRunStopped); // a reply that died mid-batch last time
      await start(controller.signal);
      // Restore skipped `ask_user` keys for the current task (empty on a fresh user message, preserved across Stop/reload + Resume).
      this.skippedQuestions = skippedAskKeys(chat);
      if (loop) await this._loop(chat, controller.signal);
    } catch (error) {
      stopped = error instanceof Cancelled || controller.signal.aborted;
      failed = !stopped;
      this._settle(chat, stopped ? TEXTS.notRunStopped : TEXTS.notRunFailed);
      let savedInCatch = false;
      await this._save(chat).then(() => { savedInCatch = true; }).catch(() => {});
      if (savedInCatch && this._workedRecorded && !chat.batchOwner) this._workedSaved = true;
      if (stopped) {
        this.emit({ type: "stopped", chat: chat.id });
      } else {
        // Resumable even when the allowance is used up: after the reset (or on another model) it carries on.
        const exhausted = !!(error && /** @type {any} */ (error).exhausted);
        this.emit({ type: "error", chat: chat.id, message: error instanceof Error ? error.message : String(error),
          resumable: chat.messages.length > 0, exhausted, credits: /** @type {any} */ (error)?.credits || null });
      }
    } finally {
      this.coordinationGrant = null;
      if (this.planChips) this.planChips[0] = "Direct · no coordinated batch";
      this.planChips = null;
      const hadBatch = !!chat.batchOwner;
      endBatch(chat);
      if (loop || hadBatch) {
        await this._worked(chat, Math.max(hadBatch ? 1 : 0, Date.now() - began - this.waited), hadBatch);
      }
      this.busy = false;
      this.controller = null;
      this.approvals.clear();
      this.approvalSettled.clear();
      this.pendingExecution = undefined;
      if (this.steers.length) {
        // Not delivered (the reply ended without another step): sent as the next message. Not after a Stop, and not
        // after a failure: then it goes back in the box, the error stays up with its Resume, and you choose. (Sent at
        // once it would be a new task, the interrupted one's reads would lose their place, and with the allowance
        // used up it would only fail again.)
        // A Stop that came after the answer arrived (while it was saved) is a Stop too: the answer is kept, the text isn't sent.
        this.emit({ type: "steer-unsent", chat: chat.id, ...this._queued(), text: this._queued().text, send: !stopped && !failed && !controller.signal.aborted });
        this.steers = [];
      }
      this.emit({ type: "busy", chat: chat.id, busy: false });
    }
  }

  /**
   * Tool-lane parent chats are uncapped by default (0 / unset → Infinity) so capable models can finish multi-step
   * tasks without artificial turn cutoffs. Assist chats and subagents keep their own round limits, and explicit
   * positive `maxRounds` values (e.g. from org policy or user override) are honored.
   * @param {Chat} chat @param {any} [settings]
   */
  _roundLimit(chat, settings = this.settings()) {
    const assist = laneOf(modelOf(chat, settings), settings) === "assist";
    if (assist) return Number(settings.assistMaxRounds) >= 1 ? Number(settings.assistMaxRounds) : (Number(settings.maxRounds) >= 1 ? Number(settings.maxRounds) : 60);
    if (settings.isSubagent) return Number(settings.maxRounds) >= 1 ? Number(settings.maxRounds) : 18;
    return Number(settings.maxRounds) >= 1 ? Number(settings.maxRounds) : Infinity;
  }

  /** @param {Chat} chat @param {AbortSignal} signal */
  async _loop(chat, signal) {
    const initialSettings = this.settings();
    const maxRounds = this._roundLimit(chat, initialSettings);
    let rounds = 0;
    let didCompact = false;
    let repairs = 0;
    let refusedWorkers = 0;
    // Lists are ephemeral. The host can replay an earlier one on a cached
    // request only after it verifies the workers and their current route.
    let roster = "", refreshRoster = true, rosterReadOnly = false;
    /** @type {{valid?:(step?:any)=>boolean|Promise<boolean>}} */
    let workerView = {};
    /** @type {Map<number,string>} */
    const prior = new Map();
    // An Assist reply that was cut off partway has been carried on from, and no reply has finished since.
    let carried = false;
    for (;;) {
      const settings = this.settings();
      const model = modelOf(chat, settings);
      // Your organization's model filter applies to what's sent, not only to what the picker offers.
      if (settings.modelAllowed && !settings.modelAllowed(model)) throw new Error(`Your organization doesn't allow the model ${model || "(none chosen)"}. Pick another in the model menu.`);
      /** @type {any} */
      let reply;
      /** @type {Stored} */
      let assistant;
      let unread = "";
      let offeredWorkers = false, offeredWrites = !settings.readOnly, offeredTests = false, offeredRun = false, offeredAsk = false;
      let interrupted = false;
      const assistLane = laneOf(model, settings) === "assist";
      if (assistLane) {
        // The Assist lane: plain text, the gateway's session, tool requests written in the reply (assist.js).
        /** @type {any} */
        let step;
        try {
          step = await this._assistStep(chat, model, settings, signal, repairs);
          carried = false;
        } catch (error) {
          // Cut off partway (the stream ended, the connection dropped, it went quiet): what Resume would do is done
          // here, once. Nothing is billed on this lane, and a reply here nearly always starts with words, so the one
          // resend a failed request gets (_patient: only while nothing has been shown) almost never applied to it.
          if (carried || !cutOffPartway(chat, error, signal)) throw error;
          carried = true;
          this.emit({ type: "retrying", chat: chat.id, why: /** @type {any} */ (error).message, carriedOn: true });
          // Reads that arrived whole run. Changes wait for a complete reply. The model learns which requests
          // ran and which were skipped. With no whole requests it is asked to carry on.
          step = partwayStep(chat);
          if (!step) {
            chat.messages.push({ role: "user", content: `${timeNote(this.now())}

${TEXTS.resume}`, meta: { typed: "Carry on", resume: true, auto: true } });
            await this._save(chat);
            this.emit({ type: "message", chat: chat.id });
            continue;
          }
        }
        if (step.repair) { repairs++; continue; }
        repairs = 0; // the allowance of asking again is for each request, not the whole turn
        ({ reply, assistant } = step);
        unread = step.unread || "";
        interrupted = reply.finishReason === "length" || !!assistant.meta?.incomplete;
      } else {
        // Before every step, not just a new message, so a long task can't run far past the limit. Only
        // earlier turns are summarised: this one's calls carry thought signatures some models check.
        // Skip fetching liveSystem mid-turn when a valid cachePrefix is already pinned and no new user message awaits a delta.
        const imgFn = (/** @type {any} */ image) => (this.host.imageUrl ? this.host.imageUrl(image) : null);
        const lastMsg = chat.messages[chat.messages.length - 1];
        const liveBrainMode = !settings.isSubagent ? (this.host.brain?.active(chat)?.mode || "off") : "off";
        const hasPinned = epochCacheSettings(chat, settings).cacheDiscount === "on" && !!(/** @type {any} */ (chat)).cachePrefix
          && pinnedPrefixOf(chat, "", { ...settings, brainMode: liveBrainMode }).pinned;
        const needsLive = !hasPinned
          || (lastMsg?.role === "user" && !lastMsg?.meta?.systemUpdate);
        const workersBeforeCompaction = offersDelegation(chat, settings);
        // Ephemeral per-step memo: shares one uninterrupted prompt/location verification between systemPrompt and workerRoster,
        // and is discarded immediately before any re-check after compaction or chat save.
        /** @type {any} */
        let step = { signal };
        /** @type {string | null} */
        let liveSystem = needsLive ? await this.host.systemPrompt(chat, step) : null;
        if (signal.aborted) throw new Cancelled();
        /** @type {{messages?: any[], system?: string, cacheDiscount?: string | null}} */
        const reuse = {};
        const onlyReads = !!settings.readOnly || this._turnReadOnly(chat);
        const refresh = async (/** @type {boolean} */ offered) => {
          prior.clear();
          rosterReadOnly = onlyReads;
          refreshRoster = false;
          const cached = epochCacheSettings(chat, settings).cacheDiscount === "on";
          workerView = {};
          if (offered && allowsWorkerHistory(chat, this.settings(), true)) {
            roster = (this.host.workerRosterAsync
              ? await this.host.workerRosterAsync(chat, onlyReads, cached ? prior : undefined, workerView, step)
              : this.host.workerRoster?.(chat, onlyReads, cached ? prior : undefined, workerView)) || "";
          } else {
            roster = "";
            this.host.forgetWorkerViews?.(chat);
          }
        };
        if (refreshRoster || lastMsg?.role === "user" || onlyReads !== rosterReadOnly
          || !workersBeforeCompaction || (await workerView.valid?.(step)) === false) {
          await refresh(workersBeforeCompaction);
        }
        if (signal.aborted) throw new Cancelled();
        let workerTokens = roster ? estimate("\n\n" + roster) : 0;
        for (const text of prior.values()) workerTokens += estimate("\n\n" + text);
        const compactStatus = await this._compactIfDue(chat, signal, taskStart(chat), {
          ...(liveSystem !== null ? { system: liveSystem } : {}), imageUrl: imgFn, reuse, workerTokens,
        });
        if (compactStatus === "done") didCompact = true;
        if (compactStatus !== "skipped") step = { signal };
        const ec = epochCacheSettings(chat, settings);
        const cacheOpts = { cacheDiscount: ec.cacheDiscount, lockFold: true };
        if (compactStatus !== "skipped") trim(chat, ec.compactAt, cacheOpts);
        if ((liveSystem === null && !pinnedPrefixOf(chat, "", settings).pinned)
          || workersBeforeCompaction !== offersDelegation(chat, settings)) {
          liveSystem = await this.host.systemPrompt(chat, step);
          if (signal.aborted) throw new Cancelled();
        }
        const readOnlyTurn = this._turnReadOnly(chat);
        const brainMode = !settings.isSubagent ? (this.host.brain?.active(chat, { readOnlyTurn })?.mode || "off") : "off";
        const effectiveSettings = { ...settings, brainMode };
        const prefix = this._resolvePrefix(chat, liveSystem ?? "", effectiveSettings);
        if (prefix.changed) { await this._save(chat); step = { signal }; }
        const { system, tools } = executionPrefix(chat, effectiveSettings, prefix);
        offeredTests = tools.some(tool => tool.function.name === "run_tests");
        offeredRun = tools.some(tool => tool.function.name === "run");
        offeredAsk = tools.some(tool => tool.function.name === ASK_TOOL_NAME);
        offeredWorkers = tools.some(tool => tool.function.name === "delegate");
        offeredWrites = tools.some(tool => tool.function.name === "edit_file");
        const offeredChanges = tools.some(tool => tool.function.name === "changes");
        // What an Assist carry-over left out (assist.js carryFit) is sent here: every kept text goes on this lane.
        if (chat.assist?.leftOut) delete chat.assist.leftOut;
        // Compaction can release the receipt identifying a worker.
        if (!offeredWorkers || !allowsWorkerHistory(chat, this.settings(), true)) await refresh(false);
        else if (compactStatus !== "skipped" || !workersBeforeCompaction) await refresh(true);
        let messages = !prior.size && compactStatus === "skipped" && !prefix.changed && reuse.messages
          && reuse.system === system && reuse.cacheDiscount === cacheOpts.cacheDiscount
          ? reuse.messages.map((m) => ({ ...m }))
          : outbound(chat, system, imgFn, { ...cacheOpts, prior });
        const made = breakdown(chat, system, tools, { ...cacheOpts, imageUrl: imgFn }); // what goes out
        for (const text of prior.values()) made.kept += 2 + text.length;
        /** @type {any} */
        let brainSnapshot = null;
        if (this.host.brain && !settings.isSubagent) {
          let lastUserIdx = -1;
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "user") { lastUserIdx = i; break; }
          }
          if (lastUserIdx >= 0) {
            const replayed = this.host.brain.applyToolReplay(chat, messages, lastUserIdx, { readOnlyTurn });
            messages = replayed.messages;
            brainSnapshot = replayed.snapshot || null;
            made.kept += replayed.bytesUsed || 0;
          }
        }
        if (roster) {
          const user = messages.findLast(m => m.role === "user");
          if (user) {
            const extra = "\n\n" + roster;
            user.content = Array.isArray(user.content) ? [...user.content, { type: "text", text: extra }] : user.content + extra;
            made.kept += extra.length;
          }
        }
        this.emit({ type: "thinking", chat: chat.id });
        reply = await this._patient(chat, { model, messages, tools,
          effort: this._turnEffort(chat, settings), signal, brainSnapshot });
        // The server's count over our estimate, so compaction triggers on real tokens (code runs about 30% over).
        const sentEstimate = estimateMessages(messages) + estimate(JSON.stringify(tools));
        if (reply.usage?.prompt_tokens > 0 && sentEstimate > 0) {
          chat.tokenRatio = Math.min(2, Math.max(0.75, reply.usage.prompt_tokens / sentEstimate));
        }
        this._spend(chat, reply.usage, reply.credits);
        this._watchCacheDrop(chat, model, reply.usage, offeredWorkers, offeredTests, offeredRun, brainMode, offeredChanges, offeredAsk);
        attribute(chat, made, reply.usage?.prompt_tokens || Math.round(sentEstimate * (chat.tokenRatio || 1)));
        this.emit({ type: "reply", chat: chat.id, model: modelOf(chat, settings), ms: reply.ms ?? 0, prompt: reply.usage?.prompt_tokens || 0,
          cached: cachedTokens(reply.usage), completion: reply.usage?.completion_tokens || 0, thinking: thinkingTokens(reply.usage),
          finish: reply.finishReason || "", calls: reply.calls.length });
        const reason = replyEnd(reply.finishReason);
        if (reason === "length") reply = { ...reply, finishReason: "length" };
        interrupted = !!reason;
        if (interrupted) this.coordinationGrant = null;
        if (interrupted && reason !== "length" && (settings.isSubagent || !reply.calls.length)) {
          throw new Error(settings.isSubagent && reason === "content_filter" ? SUBAGENT.filtered : TEXTS.interrupted);
        }
        assistant = { role: "assistant", content: reply.content };
        if (reply.calls.length) {
          const used = new Set(chat.messages.flatMap((m) => (m.tool_calls || []).map((/** @type {any} */ c) => c.id)));
          assistant.tool_calls = reply.calls.map((/** @type {any} */ call) => ({ id: unique(call.id, used), type: "function",
            function: { name: call.name, arguments: call.arguments }, ...(call.extra ? { extra_content: call.extra } : {}) }));
        }
        chat.messages.push(assistant);
      }
      if (!reply.calls.length) {
        // Its answer after the last reply with calls allowed: the turn ends here, paused (you choose whether to go on).
        const atLimit = rounds >= maxRounds;
        if (reply.finishReason === "length" && String(reply.content || "").trim()) {
          // Cut at the output limit: not an answer that's done. Kept, marked as cut off, and the turn ends as a failed one
          // does, with Resume (its "carry on"). Never carried on by itself: on the Tool lane each request is billed.
          assistant.meta = { ...assistant.meta, incomplete: true, finish: "length" };
          if (atLimit) chat.limitHit = true;
          await this._save(chat);
          this.emit({ type: "message", chat: chat.id });
          throw new Error(CUT_AT_LIMIT);
        }
        // An Assist reply that only says what it will do next ("I'll inspect processOrders first.") and holds no
        // request: nothing ran, and the turn would end as if done. Asked once a turn to send it. Not at the step limit,
        // and not when a message of yours is waiting (it goes next anyway).
        if (assistLane && !atLimit && !signal.aborted && !this.steers.length && promisesAction(reply.content) && !nudged(chat)) {
          await this._save(chat);
          this.emit({ type: "message", chat: chat.id });
          chat.messages.push({ role: "user", content: ASSIST.promised, meta: { typed: "Asked for the request it described", resume: true, auto: true, nudge: true } });
          await this._save(chat);
          this.emit({ type: "message", chat: chat.id });
          continue;
        }
        // Foreground reply is complete with no further tool calls: clear "Thinking…" and live preview immediately.
        // Owned batches keep batchOwner intact through the final checkpoint and release in finally; non-batch turns
        // record Worked once before the single final checkpoint so disk persistence doesn't require a second save.
        this.emit({ type: "finishing", chat: chat.id });
        if (atLimit) chat.limitHit = true;
        const owned = !!chat.batchOwner;
        if (!owned) {
          this.coordinationGrant = null;
          if (this.planChips) this.planChips[0] = "Direct · no coordinated batch";
          this.planChips = null;
          this._recordWorked(chat, Math.max(1, Date.now() - this._runBegan - (this.waited || 0)));
        }
        await this._save(chat);
        if (!owned) this._workedSaved = true;
        this.emit({ type: "message", chat: chat.id });
        if (!atLimit && !settings.isSubagent) this.host.brain?.onTurnComplete?.(chat, { compacted: didCompact, readOnlyTurn: this._turnReadOnly(chat) });
        this.emit({ type: "done", chat: chat.id, ...(atLimit ? { limit: maxRounds } : {}) });
        this._title(chat);
        return;
      }
      // Check the round limit BEFORE marking askDisposition so over-limit ask_user batches never
      // fabricate interrupted or cancelled ask records on crash/reload recovery.
      const overLimit = rounds + 1 > maxRounds;
      if (assistant.tool_calls?.some((/** @type {any} */ c) => c.function?.name === ASK_TOOL_NAME)) {
        const eligibleAsk = !overLimit && offeredAsk && !assistLane && !settings.isSubagent && settings.interactive !== false;
        const askList = assistant.tool_calls.filter((/** @type {any} */ c) => c.function?.name === ASK_TOOL_NAME);
        const validAsk = eligibleAsk && !interrupted && askList.length >= 1 && askList.length <= MAX_CARDS
          && askList.every((/** @type {any} */ c) => !parseArguments(ASK_TOOL_NAME, c.function.arguments, false).problem);
        assistant.meta = {
          ...assistant.meta,
          askDisposition: validAsk ? "eligible" : overLimit ? "limit" : !eligibleAsk ? "unavailable" : "invalid",
        };
      }
      // Persist ownership before dispatch, including the gap between a provider
      // changing the file and its first checkpoint.
      beginBatch(chat);
      await this._save(chat);
      this.emit({ type: "message", chat: chat.id });
      rounds += 1;
      if (rounds > maxRounds) {
        this._settle(chat, TEXTS.notRunLimit);
        chat.limitHit = true;
        await this._save(chat);
        this.emit({ type: "message", chat: chat.id });
        this.emit({ type: "done", chat: chat.id, limit: maxRounds, refusedBatch: true });
        return;
      }
      const firstResult = chat.messages.length;
      const workerRefusal = await this._batch(chat, assistant, interrupted, maxRounds - rounds, signal, unread,
        offeredWorkers && !interrupted, offeredWrites, offeredTests, offeredRun, offeredAsk);
      if (signal.aborted) throw new Cancelled();
      // A finished assignment can exceed the retention cap or fail after it
      // claimed the old thread. Stop offering that ID in the very next request.
      refreshRoster = chat.messages.slice(firstResult).some(m =>
        m.meta?.name === "delegate" ? !m.meta.worker : m.meta?.change || m.meta?.changes?.length);
      refusedWorkers = workerRefusal && !this.steers.length ? refusedWorkers + 1 : 0;
      if (refusedWorkers === WORKER_REFUSAL_LIMIT - 1 && offeredWorkers) {
        const meta = chat.messages[taskStart(chat)]?.meta;
        if (meta?.workersClosed) {
          meta.hideWorkers = true;
          await this._save(chat);
        }
      }
      if (refusedWorkers >= WORKER_REFUSAL_LIMIT) {
        throw new Error("The model kept requesting unavailable workers. Stopped to avoid more requests. Resume to try again or switch models.");
      }
      if (!assistLane && !settings.isSubagent && this.host.inspectChanges) {
        const changes = chat.messages.slice(firstResult).flatMap(m => m.meta?.changes ?? (m.meta?.change ? [m.meta.change] : []));
        const frame = await this.host.inspectChanges(changes, signal);
        if (signal.aborted) throw new Cancelled();
        if (frame) {
          // Only after ALL tool results. An automatic continuation keeps the original turn's
          // Review, Undo, read-only policy, step limit and compaction boundary.
          chat.messages.push({ role: "user", content: frame.content,
            meta: { resume: true, auto: true, typed: frame.image.name, visualFrame: frame.image } });
          await this._save(chat);
          this.emit({ type: "message", chat: chat.id });
        }
      }
    }
  }

  /**
   * One step on the Assist lane: what to send (sessionPlan: only the new message while the gateway's session holds
   * the chat; else the introduction, or the conversation carried over), the reply, its tool requests parsed into
   * ordinary tool calls (stored as the Tool lane stores them), and the session it came back with. A session that
   * answers 502 has ended: the conversation is carried over once. A request that can't be read is asked for again.
   * @param {Chat} chat @param {string} model @param {any} settings @param {AbortSignal} signal @param {number} repairs
   * @returns {Promise<{memoryStep:any} | {repair: true} | {repair?: false, reply: any, assistant: Stored, unread?: string}>}
   */
  async _assistStep(chat, model, settings, signal, repairs) {
    // Nothing is trimmed on this lane: its tokens aren't billed, so there's nothing to save by cutting what the model
    // read. A session holds it all anyway; a carry-over takes what fits in its own budget (carryBudget), newest first.
    const context = (await this.host.assistContext?.(chat, signal)) || { workspace: "" };
    if (signal.aborted) throw new Cancelled();
    const block = String(settings.assistSessionBlock || "").trim();
    const readOnlyTurn = this._turnReadOnly(chat);
    const brainActive = !settings.isSubagent ? this.host.brain?.active(chat, { readOnlyTurn }) : null;
    const assistCtx = brainActive?.enabled
      ? { ...context, readOnly: context.readOnly || readOnlyTurn, brainTools: true, brainIntro: brainActive.brainIntro, pcNote: brainActive.pcNote }
      : context;
    let plan = sessionPlan(chat, model, settings, assistCtx, resultText);
    // An idle (>12h) or small (<15k tok) Assist session that answers 502 is carried over immediately without a 6-12s retry.
    const fastFail = (/** @type {any} */ p) => p.kind === "stateful"
      && (Date.now() - (chat.assist?.usedAt || 0) >= 12 * 3600_000 || estimateMessages(chat.messages) < 15_000);
    // Whether this request has been handed to the connection: a Stop before that leaves the session as it was.
    let dispatched = false;
    /** @type {{suffix: string, rows: any[], snapshot: any}} */
    let lastPrepared = { suffix: "", rows: [], snapshot: null };
    const send = (/** @type {any} */ p) => {
      dispatched = false;
      const canonicalSessionKey = (/** @type {any} */ value) => {
        if (!value || typeof value !== "object") return "";
        const norm = (/** @type {any} */ v) => {
          if (v === null || typeof v !== "object") return v;
          if (Array.isArray(v)) return v.map((item) => norm(item));
          /** @type {Record<string, any>} */
          const out = {};
          for (const k of Object.keys(v).sort()) {
            if (v[k] !== undefined) out[k] = norm(v[k]);
          }
          return out;
        };
        return JSON.stringify(norm(value));
      };
      const sessionKey = p.kind === "stateful" && p.session?.fields ? canonicalSessionKey(p.session.fields) : "";
      lastPrepared = brainActive?.enabled && this.host.brain?.prepareAssistEvidence
        ? this.host.brain.prepareAssistEvidence(chat, p.kind === "stateful", { readOnlyTurn, sessionKey })
        : { suffix: brainActive?.enabled ? (this.host.brain?.assistEvidence?.(chat, p.kind === "stateful") || "") : "", rows: [], snapshot: null };
      const outMessages = lastPrepared.suffix
        ? [{ ...p.messages[0], content: String(p.messages[0].content || "") + lastPrepared.suffix }]
        : p.messages;
      return this._patient(chat, { model, messages: outMessages, assist: true, session: p.session, sessionBlock: block, fastFail502: fastFail(p),
        noUncertainRetry: p.kind === "stateful", signal, brainSnapshot: lastPrepared.snapshot, onDispatch: () => { dispatched = true; } });
    };
    this.emit({ type: "thinking", chat: chat.id, assistKind: plan.kind });
    /** @type {any} */
    let reply;
    // A reply cut off partway in the session: the session has what was sent, so a carry-on sends only what's new (it
    // used to send the results it had already been given again).
    const before = chat.messages.length;
    // Stopped once it may have reached the session (handed over, or words came back): the session is given up, and the
    // next request you make carries the conversation over instead of saying it again in the session.
    const cut = (/** @type {any} */ error) => {
      const last = chat.messages[chat.messages.length - 1];
      const partial = chat.messages.length === before + 1 && last.role === "assistant" && last.meta?.incomplete;
      if (error instanceof Cancelled || signal.aborted) {
        if (dispatched || partial) stoppedInSession(chat, plan);
        return;
      }
      if (partial) heldThroughCut(chat, plan, before);
    };
    try {
      reply = await send(plan);
    } catch (error) {
      const err = /** @type {any} */ (error);
      const uncertainSession = plan.kind === "stateful" && err?.transient && err?.uncertain
        && !err?.exhausted && !signal.aborted && chat.messages.length === before;
      if (!(plan.kind === "stateful" && (err?.status === 502 || uncertainSession))) { cut(error); throw error; }
      const why = err?.status === 502 ? "ended" : "uncertain";
      this.emit({ type: "assist", chat: chat.id, kind: "ended", chars: 0,
        note: err?.status === 502 ? "the session ended (HTTP 502): carrying the conversation over" : "the session connection reset before reply: carrying the conversation over" });
      chat.assist = { lost: true, why, since: Date.now() };
      this.host.brain?.clearAssistHeld?.(chat);
      plan = sessionPlan(chat, model, settings, assistCtx, resultText);
      try { reply = await send(plan); } catch (again) { cut(again); throw again; }
    }
    // What actually went out (without ephemeral <brain_evidence>), kept beside what's shown.
    if (plan.single && (plan.kind === "fresh" || plan.messages[0].content !== (plan.single.meta?.sent ?? plan.single.content))) {
      plan.single.meta = { ...plan.single.meta, sent: plan.messages[0].content };
    }
    const u = /** @type {any} */ (chat.usage);
    const sent = plan.messages.reduce((sum, m) => sum + estimate(m.content), Math.ceil(lastPrepared.suffix.length / CHARS_PER_TOKEN));
    const held = plan.kind === "stateful" ? (Number.isFinite(u.assistContext) ? u.assistContext : estimateMessages(chat.messages)) : 0;
    const prompt = Math.max(reply.usage?.prompt_tokens || 0, held + sent);
    const completion = Math.max(reply.usage?.completion_tokens || 0, estimate(reply.content));
    u.assistContext = prompt + completion;
    this._spend(chat, { prompt_tokens: prompt, completion_tokens: completion }, reply.credits, true);
    const reason = replyEnd(reply.finishReason);
    if (reason === "length") reply = { ...reply, finishReason: "length" };
    if (reason && reason !== "length") throw new Error(settings.isSubagent && reason === "content_filter" ? SUBAGENT.filtered : TEXTS.interrupted);
    const parsed = parseReply(reply.content, { cutOff: reply.finishReason === "length" });
    this.emit({ type: "reply", chat: chat.id, model, ms: reply.ms ?? 0, prompt: reply.usage?.prompt_tokens || 0,
      completion: reply.usage?.completion_tokens || 0, finish: reply.finishReason || "", calls: parsed.calls.length });
    /** @type {Stored} */
    const assistant = { role: "assistant", content: parsed.visible, meta: { lane: "assist", raw: reply.content } };
    if (parsed.calls.length) assistant.tool_calls = assistCalls(chat, parsed.calls);
    chat.messages.push(assistant);
    const note = holdSession(chat, model, plan, reply, sessionId);
    // Seed Assist held passages AFTER holdSession so held binds to the exact live session ID (resetting on 502 rollover).
    const canonicalKey = (/** @type {any} */ value) => {
      if (!value || typeof value !== "object") return "";
      const norm = (/** @type {any} */ v) => {
        if (v === null || typeof v !== "object") return v;
        if (Array.isArray(v)) return v.map((item) => norm(item));
        /** @type {Record<string, any>} */
        const out = {};
        for (const k of Object.keys(v).sort()) {
          if (v[k] !== undefined) out[k] = norm(v[k]);
        }
        return out;
      };
      return JSON.stringify(norm(value));
    };
    const activeSessionKey = chat.assist?.fields ? canonicalKey(chat.assist.fields) : "";
    this.host.brain?.commitAssistEvidence?.(chat, lastPrepared.rows, lastPrepared.snapshot, activeSessionKey);
    this.emit({ type: "assist", chat: chat.id, kind: plan.kind, chars: plan.messages[0].content.length, note });
    if (!parsed.calls.length && parsed.found) {
      // A request it meant but that can't be used: asked for again (a couple of times), in the user's words.
      if (repairs >= MAX_REPAIRS) { await this._save(chat); throw new Error(ASSIST.gaveUp); }
      const offeredList = Object.keys(TOOLS).filter((t) => t !== "delegate" && (!settings.readOnly || READ_ONLY.has(t)));
      const text = reply.finishReason === "length" ? ASSIST.cutOff
        : parsed.unavailableAsk ? `${ASK.unavailable} ${ASSIST.unknownTool(ASK_TOOL_NAME, offeredList)}`
        : parsed.unknown ? ASSIST.unknownTool(parsed.unknown, offeredList) : ASSIST.repair(parsed.problem || "it couldn't be read");
      chat.messages.push({ role: "user", content: text, meta: { typed: "Asked for the tool request again", resume: true, repair: true } });
      await this._save(chat);
      this.emit({ type: "message", chat: chat.id });
      return { repair: true };
    }
    // Requests after the ones that can run, which can't: one couldn't be used, and those after it may rely on it. The
    // model is told with the results (it used to hear nothing, and reported the task done with only part of it made).
    const unread = parsed.calls.length && parsed.problem
      ? ASSIST.unread(reply.finishReason === "length" ? "your reply was cut off at the length limit before it ended" : parsed.problem, parsed.after) : "";
    // "length" only for a reply with no requests: words cut at the output limit (_loop ends the turn with Resume).
    return { reply: { content: parsed.visible, calls: assistant.tool_calls || [], finishReason: reason, usage: reply.usage }, assistant, unread };
  }

  /**
   * Run one reply's calls in order. Each gets its own tool message.
   * @param {Chat} chat @param {Stored} assistant @param {boolean} cutOff @param {number} roundsLeft @param {AbortSignal} signal
   * @param {string} [unread] an Assist reply's requests after these that couldn't be used, as the model is told it
   * @param {boolean} [offeredWorkers] tool availability in the actual outbound request
   * @param {boolean} [offeredWrites] whether this request allowed changes when it left the host
   * @param {boolean} [offeredTests] actual outbound test tool, never inferred from the reply
   * @param {boolean} [offeredRun] actual outbound run tool, likewise
   * @param {boolean} [offeredAsk] actual outbound ask_user tool, likewise
   * @returns {Promise<boolean>} only unavailable workers were requested
   */
  async _batch(chat, assistant, cutOff, roundsLeft, signal, unread = "", offeredWorkers = false, offeredWrites = false, offeredTests = false, offeredRun = false, offeredAsk = false) {
    const calls = assistant.tool_calls || [];
    const failure = new AbortController();
    /** @type {Error | null} */
    let checkpointFailure = null;
    signal = AbortSignal.any([signal, failure.signal]);
    const within = calls.map((_, index) => index < MAX_BATCH);
    const seen = new Set();
    let runExecuted = 0;
    /** @type {string | null} why the rest won't run */
    let skip = null;
    // Keep unrelated edits available when one change in a batch fails.
    const dependencies = editDependencies(this.host);
    /** @type {Stored[]} */
    const added = [];
    let batchDirty = false;
    let batchChars = 0;
    const settings = this.settings();
    const assistLane = laneOf(modelOf(chat, settings), settings) === "assist";
    const preservePrefix = epochCacheSettings(chat, settings).cacheDiscount === "on";
    const batchLimit = (assistLane ? ASSIST_BATCH_RESULT_CHARS : preservePrefix ? CACHED_BATCH_RESULT_CHARS : MAX_BATCH_RESULT_CHARS) / Math.max(1, chat.tokenRatio || 1);
    const resultCap = !assistLane && preservePrefix ? CACHED_RESULT_CHARS : MAX_RESULT_CHARS;
    // Several edits and writes in a reply: their files' problems are checked once, together, after the last of them.
    // (One file's check waits a moment for its language server; one after each change made twenty changes twenty
    // waits, checked files before the rest were written, and reported the errors a half-made change always has.)
    const group = calls[0]?.id || "";
    const parsedAll = calls.map((call, index) => parseArguments(call.function.name, call.function.arguments, cutOff && index === calls.length - 1));
    // Dedicated sequential handling for `ask_user` batches (Alloy 3.2.29 parity): never execute non-ask siblings.
    if (calls.some((call) => call.function.name === ASK_TOOL_NAME)) {
      await this._askBatch(chat, calls, parsedAll, cutOff, roundsLeft, signal, assistLane, offeredAsk);
      return false;
    }
    // By the arguments as they're run (another agent's name for path, a call's slips forgiven), not as written.
    const editsTo = calls.map((other, index) => GROUPED.has(other.function.name) ? pathKey(parsedAll[index].args.path) : "");
    // Reads started ahead of their turn (see READS_AT_ONCE): the call's place in the reply, and its result on the way.
    /** @type {Map<number, Promise<ToolResult>>} */
    const ahead = new Map();
    let currentIndex = 0;
    const maxStepChars = resultCap + 256;
    /** @type {Map<number, number>} */
    const resolvedChars = new Map();
    /** Per-call reserved preflight upper bound (< maxStepChars) when relied on to emit a live checkmark for a later
     * sibling, serving as the floor bound while `effectiveBudget` still lets grown calls use genuine spare room.
     * @type {Map<number, number>} */
    const committedCaps = new Map();
    /** Indices of look-ahead calls whose live checkmark (✓) has already been emitted to the UI.
     * @type {Set<number>} */
    const emittedLive = new Set();
    /** @type {Map<number, {id: string, name: string, result: ToolResult}>} */
    const heldDone = new Map();
    /** Per-call admission gate: resolves `true` once call `at` passes admission (no approval needed or user clicked
     * Allow) and `false` once declined, stopped, steered, or skipped. Prevents later look-ahead reads from running,
     * flashing progress, or entering the transcript while an earlier call's async admission or approval is unresolved.
     * @type {Map<number, {promise: Promise<boolean>, resolve: (ok: boolean) => void, done: boolean, ok: boolean}>} */
    const admissionGates = new Map();
    const gateOf = (/** @type {number} */ at) => {
      let g = admissionGates.get(at);
      if (!g) {
        /** @type {(ok: boolean) => void} */
        let resolve = () => {};
        const promise = new Promise((r) => { resolve = r; });
        g = {
          promise,
          done: false,
          ok: false,
          resolve: (ok) => {
            if (g.done) return;
            g.done = true;
            g.ok = ok;
            resolve(ok);
          },
        };
        admissionGates.set(at, g);
      }
      return g;
    };
    const waitEarlierAdmissions = (/** @type {number} */ from, /** @type {number} */ at) => {
      if (at <= from) return undefined;
      const gates = [];
      for (let j = from; j < at; j++) gates.push(gateOf(j).promise);
      return Promise.all(gates).then((results) => results.every(Boolean));
    };
    const closeOpenGates = () => {
      for (const g of admissionGates.values()) g.resolve(false);
    };
    /** Unified ignored-argument notice appended identically during live sizing and final serialization.
     * @param {number} idx */
    const ignoredNotice = (idx) => parsedAll[idx].ignored?.length
      ? "\n\n" + TEXTS.ignored(calls[idx].function.name, parsedAll[idx].ignored) : "";
    /** Mathematically safe upper bound for an unresolved earlier sibling using known leaf file size when available,
     * falling back to full `maxStepChars` so genuine batch overflow never emits premature green checkmarks. @param {number} j */
    const unknownEstimate = (j) => {
      const committed = committedCaps.get(j);
      if (committed !== undefined) return committed;
      const callName = calls[j].function.name;
      const ignoredLen = ignoredNotice(j).length;
      if (callName === "read_file" && this.host.readUpperBound) {
        const bound = this.host.readUpperBound(callName, parsedAll[j].args, maxStepChars);
        if (typeof bound === "number" && Number.isFinite(bound) && bound >= 0) {
          return Math.min(maxStepChars, bound + ignoredLen);
        }
      }
      return maxStepChars;
    };
    /** Exact maximum output length call `idx` can use without pushing any already-emitted later call (`k > idx`)
     * over `batchLimit`. Uses all genuine spare batch room before truncating a grown file. @param {number} idx */
    const effectiveBudget = (idx) => {
      let maxAllowed = Infinity;
      for (const k of emittedLive) {
        if (k <= idx) continue;
        let other = 0;
        for (let m = currentIndex; m < k; m++) {
          if (m === idx) continue;
          const known = resolvedChars.get(m);
          other += known !== undefined ? known : (committedCaps.get(m) ?? unknownEstimate(m));
        }
        const room = (batchLimit - 1) - batchChars - other;
        if (room < maxAllowed) maxAllowed = room;
      }
      return maxAllowed;
    };
    /** Cap a tool output to `resultCap` and only further cap when keeping it full would overflow already-emitted later calls.
     * @param {number} idx @param {string} rawOutput */
    const fitOutput = (idx, rawOutput) => {
      const normal = capped(rawOutput, resultCap);
      const budget = effectiveBudget(idx);
      if (Number.isFinite(budget) && normal.length > budget) {
        if (budget <= 256) return normal.slice(0, Math.max(0, budget));
        return capped(rawOutput, Math.max(1, Math.min(resultCap, budget - 256)));
      }
      return normal;
    };
    /** Whether a resolved parallel read is guaranteed to fit under `batchLimit` given still-pending earlier calls.
     * When returning true using any unresolved `< maxStepChars` preflight bound, records `at` in `emittedLive` and
     * locks the floor bound in `committedCaps` so mid-flight growth never flips ✓ to "Not run". @param {number} at */
    const canFit = (at) => {
      if (at <= currentIndex) return true;
      const callName = calls[at].function.name;
      if (callName === "delegate" || !isReadOnlyCall(callName, parsedAll[at].args)) return true;
      let worst = batchChars;
      /** @type {[number, number][]} */
      const usedBounds = [];
      for (let j = currentIndex; j < at; j++) {
        const known = resolvedChars.get(j);
        if (known !== undefined) {
          worst += known;
        } else {
          const est = unknownEstimate(j);
          worst += est;
          if (est < maxStepChars) usedBounds.push([j, est]);
        }
        if (worst >= batchLimit) return false;
      }
      if (worst < batchLimit) {
        emittedLive.add(at);
        for (const [j, est] of usedBounds) {
          const prev = committedCaps.get(j);
          if (prev === undefined || est < prev) committedCaps.set(j, est);
        }
        return true;
      }
      return false;
    };
    const promoteHeld = () => {
      if (!heldDone.size) return;
      for (const [idx, item] of [...heldDone.entries()]) {
        if (idx <= currentIndex) { heldDone.delete(idx); continue; }
        if (!canFit(idx)) continue;
        heldDone.delete(idx);
        const rawOut = fitOutput(idx, String(item.result.output || "") + ignoredNotice(idx));
        const liveOut = item.name === "delegate" ? "" : item.result.keep ? rawOut + "\n\n" + item.result.keep : rawOut;
        this.emit({ type: "step-done", chat: chat.id, id: item.id, name: item.name, ms: item.result.ms,
          failed: !!item.result.failed, summary: item.result.summary, hasOutput: !!liveOut,
          ...(liveOut ? { output: liveOut.length > 6_000 ? liveOut.slice(0, 6_000) + "\n…" : liveOut } : {}) });
      }
    };
    const settledAt = (/** @type {number} */ at) => (/** @type {ToolResult} */ res) => {
      const fitted = fitOutput(at, String(res.output || "") + ignoredNotice(at));
      resolvedChars.set(at, fitted.length);
      const fit = canFit(at);
      if (!fit) heldDone.set(at, { id: calls[at].id, name: calls[at].function.name, result: res });
      return { fit, output: fitted, after: promoteHeld };
    };
    const canDeferRules = calls.length > 1 && typeof this.host.commitRules === "function";
    /** Rule keys whose explicit read in this batch was truncated or discarded, so later siblings drop stale pre-growth snapshots.
     * @type {Set<string>} */
    const staleRuleKeys = new Set();
    const isEditDelegate = (/** @type {number} */ at) => calls[at].function.name === "delegate" && delegateMode(parsedAll[at].args) === "edit";
    const proposing = calls.some((c) => c.function.name === "delegate");
    const coordinated = proposing && chat.messages[taskStart(chat)]?.meta?.coordinated;
    const grant = this.coordinationGrant;
    const groupPlan = coordinated && offeredWorkers && offeredWrites && grant && this.host.editScope && !assistLane && !settings.readOnly
      && !cutOff && !signal.aborted && !this.steers.length && this._allowDelegate(chat) && !this._turnReadOnly(chat)
      && modelOf(chat, settings) === grant.model && (!settings.modelAllowed || settings.modelAllowed(grant.model))
      && calls.every((_, i) => isEditDelegate(i))
      ? coordination.prepare(grant, assistant.content || "", parsedAll, batchLimit, this.host.editScope) : null;
    if (coordinated) this.coordinationGrant = null; // one proposal, including a refused batch
    if (coordinated && !groupPlan) {
      this.refusedGroups++;
      if (this.planChips) this.planChips[0] = "Direct · coordination unavailable";
      this.planChips = null;
    }
    const groupChips = groupPlan ? this.planChips : null;
    if (groupPlan) {
      if (groupChips) groupChips[0] = "Coordinate · batch incomplete";
      this.planChips = null;
      parsedAll.forEach(({ args }, i) => { args.task = COORDINATION.editor(i + 1, groupPlan.plan); });
    }
    const assignment = (/** @type {number} */ i) => groupPlan
      ? { ...groupPlan.scopes[i], model: groupPlan.grant.model } : undefined;
    /** @type {Map<number, string>} */
    const scopeErrors = new Map();
    const scopeAt = (/** @type {number} */ at) => {
      const paths = parsedAll[at].args?.paths;
      if (!Array.isArray(paths) || !paths.length) { scopeErrors.set(at, SUBAGENT.needsPaths); return []; }
      try {
        const resolved = this.host.resolveScope ? this.host.resolveScope(paths) : paths;
        if (Array.isArray(resolved)) return resolved;
        scopeErrors.set(at, resolved.error);
        return [];
      }
      catch { return []; } // unresolved scopes conflict with everything
    };
    const denial = (/** @type {number} */ at) => scopeErrors.get(at) || SUBAGENT.disabled;
    const eligibleScope = (/** @type {number} */ at) => {
      const scope = scopeAt(at);
      if (!scope.length || !dependencies.blocks(parsedAll[at].args.paths)) return scope;
      scopeErrors.set(at, TEXTS.notRun);
      return [];
    };
    // Only a proposal reached in request order can authorize look-ahead.
    const scoutsOnly = proposing && calls.every((call, i) => call.function.name === "delegate" && !isEditDelegate(i));
    const automatic = proposing && !coordinated
      ? automaticWorkers(calls.slice(0, MAX_BATCH).map((call, i) =>
        call.function.name !== "delegate" || parsedAll[i].problem || cutOff || assistLane || signal.aborted
          || (isEditDelegate(i) && (!offeredWrites || settings.readOnly || this._turnReadOnly(chat)))
          ? null : parsedAll[i].args), eligibleScope, scoutsOnly ? this.previousScouts : new Map(),
        i => parsedAll[i].ignored?.length ? 2 + TEXTS.ignored("delegate", parsedAll[i].ignored).length : 0, denial, (i, evidence) => {
          if (allowsWorkerHistory(chat, this.settings()) && this.host.canResumeWorker?.(chat, parsedAll[i].args, evidence)) return true;
          scopeErrors.set(i, SUBAGENT.expired);
          return false;
        }) : null;
    this.previousScouts = new Map();
    let evaluatedProposal = false, attemptedWorker = false;
    // Persist a change before waiting on another model request or an earlier sibling.
    // The store serializes concurrent saves and recovers unfinished batches on reload.
    const checkpoint = (/** @type {number} */ at) => async (/** @type {any} */ change, /** @type {any} */ snapshot = undefined) => {
      assistant.meta ??= {};
      const pending = assistant.meta.pendingChanges ??= {};
      (pending[at] ??= []).push(change);
      this.coordinationGrant = null; // direct edits already underway cannot be checked as part of a later group
      // Optional evidence must never prevent a recovery checkpoint.
      try { groupPlan?.record(change, snapshot); } catch { /* counted as unavailable */ }
      try { await this._save(chat); }
      catch {
        // A provider has already committed. Stop siblings inside the callback,
        // before the child can queue another write or ask the model to retry.
        checkpointFailure ??= new Error("A file changed but its recovery record could not be saved. Further changes stopped. Check the files and backups before continuing.");
        failure.abort();
      }
    };
    const reconcile = (/** @type {number} */ at, /** @type {ToolResult} */ result) => {
      const pending = assistant.meta?.pendingChanges;
      if (!pending?.[at]) return result;
      if (calls[at].function.name === "delegate") result.changes = pending[at];
      else result.change = pending[at][0];
      delete pending[at];
      if (!Object.keys(pending).length) delete assistant.meta.pendingChanges;
      return result;
    };
    /** Whether the call at `at` can launch concurrently beside `from` (parallel reads/scouts, or disjoint edit subagents). */
    const together = (/** @type {number} */ at) => {
      const name = calls[at].function.name;
      const parsed = parsedAll[at];
      if (!within[at] || parsed.problem) return false;
      if (BRAIN_TOOL_NAMES.has(name)) return false;
      if (name === "delegate") {
        if (this.steers.length || !offeredWorkers || !this._allowDelegate(chat) || (coordinated && !groupPlan) || (automatic && automatic.decision.get(at) !== "run")) return false;
        if (delegateMode(parsed.args) === "edit") return offeredWrites && !this._readOnlyNow(name, parsed.args) && !this._turnReadOnlyNow(name, chat, parsed.args);
        return true;
      }
      return TOGETHER.has(name) && !this.host.needsApproval(name, parsed.args);
    };
    /** Start compatible neighbour calls in parallel, up to READS_AT_ONCE in all. */
    const startAhead = (/** @type {number} */ from) => {
      if (signal.aborted || this.steers.length || batchChars >= batchLimit) return; // stopped, steered, or the reply's results are already as much as one may bring back
      const fromEditDelegate = isEditDelegate(from);
      // Reserve worst-case space before paying for another report. Direct reads
      // retain their usual concurrency, even when no more scouts would fit.
      const reserve = (/** @type {number} */ at) => calls[at].function.name === "delegate"
        ? (automatic?.cost(at) ?? MAX_REPORT_CHARS) : resultCap + 256;
      let reserved = batchChars + reserve(from);
      /** @type {string[][]} */
      const editScopes = fromEditDelegate ? [scopeAt(from)] : [];
      const prints = new Set([...seen, fingerprint(calls[from].function.name, parsedAll[from].args)]);
      let running = [...ahead.keys()].filter((at) => at > from).length + 1;
      for (let at = from + 1; at < calls.length && running < READS_AT_ONCE; at++) {
        const atEditDelegate = isEditDelegate(at);
        if (atEditDelegate !== fromEditDelegate) break; // keep disjoint edit subagents grouped apart from read batches
        reserved += reserve(at);
        if (automatic?.decision.get(at) === "duplicate" || automatic?.decision.get(at) === "direct") continue;
        if (calls[at].function.name === "delegate" && reserved > batchLimit) break;
        if (ahead.has(at)) {
          prints.add(fingerprint(calls[at].function.name, parsedAll[at].args));
          if (atEditDelegate) editScopes.push(scopeAt(at));
          continue;
        }
        const print = together(at) ? fingerprint(calls[at].function.name, parsedAll[at].args) : "";
        if (!print || prints.has(print)) break; // a change, a call to ask about, or a repeat: in its own turn
        if (atEditDelegate) {
          const curPaths = scopeAt(at);
          if (editScopes.some((prev) => scopesOverlap(prev, curPaths))) break;
          editScopes.push(curPaths);
        }
        prints.add(print);
        // together just checked this read, synchronously. Admission still
        // rechecks the path, including after any approval wait, and waits on
        // earlier siblings' admission gates before running or publishing output.
        const work = this._runOne(chat, calls[at].id, calls[at].function.name, parsedAll[at].args, labelOf(calls[at].function.name, parsedAll[at].args), signal, undefined, checkpoint(at), assignment(at), null, settledAt(at), canDeferRules, true, gateOf(at), waitEarlierAdmissions(from, at));
        work.catch(() => {}); // awaited in its turn; never an unhandled rejection if that turn doesn't come
        ahead.set(at, work);
        running++;
      }
    };
    try {
      for (let index = 0; index < calls.length; index++) {
        currentIndex = index;
        const call = calls[index];
        const name = call.function.name;
        const parsed = parsedAll[index];
        const label = labelOf(name, parsed.args);
        /** @type {ToolResult} */
        let result;
        // Refused before it ran (its arguments, a stand-in for text): a change refused so is a change that failed.
        let refused = false;
        if (signal.aborted) skip = TEXTS.notRunStopped;
        if (automatic && offeredWorkers && name === "delegate" && within[index] && !skip && this._allowDelegate(chat)
          && !this.steers.length && (offeredWrites || !isEditDelegate(index)) && !this._readOnlyNow(name, parsed.args) && !this._turnReadOnlyNow(name, chat, parsed.args)) {
          if (!ahead.has(index)) automatic.admit(index, batchLimit - batchChars);
          // Malformed calls never enter a group. A skipped call, unlike a
          // malformed one, says nothing about the value of the next proposal.
          evaluatedProposal ||= !!parsed.problem || automatic.decision.has(index);
        }
        const decision = automatic?.decision.get(index);
        if (ahead.has(index) && name === "delegate") {
          // A launched worker owns a real result even if Stop, policy or the budget changed.
          seen.add(fingerprint(name, parsed.args));
          if (!skip && together(index)) startAhead(index);
          const pre = await /** @type {Promise<any>} */ (ahead.get(index));
          result = pre?._deferToTurn ? { output: skip || TEXTS.notRun, summary: "Not run: " + label, failed: true } : pre;
        } else if (ahead.has(index) && skip) {
          seen.add(fingerprint(name, parsed.args));
          const pre = await /** @type {Promise<any>} */ (ahead.get(index));
          if (pre?._deferToTurn || skip === TEXTS.notRun) {
            if (pre && !pre._deferToTurn) this.host.commitRules?.(chat, pre, { delivered: false, staleRuleKeys });
            result = { output: skip, summary: "Not run: " + label, failed: true };
          } else {
            result = pre;
          }
        } else if (skip) {
          result = { output: skip, summary: "Not run: " + label, failed: true };
        } else if (!within[index]) {
          result = { output: TEXTS.notRunBatch(MAX_BATCH), summary: "Not run: " + label, failed: true };
        } else if (cutOff && name !== "run" && name !== "run_tests" && (name === "delegate" || !isReadOnlyCall(name, parsed.args)) && !parsed.problem) {
          result = { output: TEXTS.interrupted, summary: "Not run (interrupted reply): " + label, failed: true };
        } else if (name === "run_tests") {
          // Never use the generic tool dispatcher, look-ahead or change approvals for execution.
          const now = this.settings();
          if (!offeredTests || !offeredWrites || assistLane || this.steers.length || !allowsTests(chat, now)) {
            // Still offered to this chat, but not for this task (a plan, a note, a decline...): told why.
            result = this.steers.length ? { output: TESTS.steered, summary: "Tests skipped after your message", failed: true }
              : offeredTests && offeredWrites && !assistLane && now.testRunner === true && offersExecution(chat, now) ? taskRefusal(chat, name, label)
              : { output: TESTS.unavailable, summary: "Tests not run", failed: true };
          } else if (cutOff) {
            result = parsed.problem === TEXTS.cutOff
              ? { output: TEXTS.cutOff, summary: "Tests not run (cut off)", failed: true }
              : { output: TEXTS.interrupted, summary: "Not run (interrupted reply): " + label, failed: true };
          } else if (calls.length !== 1 || parsed.problem) {
            result = { output: calls.length !== 1 ? TESTS.separate : parsed.problem, summary: "Tests not run", failed: true };
            skip = TEXTS.notRun;
          } else {
            result = await this._runTests(chat, call.id, parsed.args, label, signal);
          }
        } else if (name === "run") {
          // Executed sequentially in order alongside native tools; never uses look-ahead or file-edit approvals.
          const now = this.settings();
          if (!offeredRun || !offeredWrites || assistLane || this.steers.length || !allowsRun(chat, now)) {
            if (this.steers.length) {
              result = { output: RUN.steered, summary: "Command not run after your message", failed: true };
              skip = RUN.skippedAfterSteer;
            } else {
              result = offeredRun && offeredWrites && !assistLane && now.runEnabled === true && offersExecution(chat, now) ? taskRefusal(chat, name, label)
                : { output: RUN.unavailable, summary: "Command not run", failed: true };
            }
          } else if (cutOff) {
            result = parsed.problem === TEXTS.cutOff
              ? { output: TEXTS.cutOff, summary: "Command not run (cut off)", failed: true }
              : { output: TEXTS.interrupted, summary: "Not run (interrupted reply): " + label, failed: true };
          } else if (parsed.problem) {
            result = { output: parsed.problem, summary: "Command not run", failed: true };
          } else {
            result = await this._runCommand(chat, call.id, parsed.args, label, signal);
            if (result.invocation) {
              // Command may have modified workspace files; clear batch read-dedup cache so later reads see fresh state.
              seen.clear();
              runExecuted++;
            }
            if (/** @type {any} */ (result).declined && !signal.aborted) {
              skip = RUN.skippedAfterDecline;
            } else if (this.steers.length && !signal.aborted) {
              skip = RUN.skippedAfterSteer;
            } else if (signal.aborted) {
              skip = TEXTS.notRunStopped;
            }
          }
        } else if (BRAIN_TOOL_NAMES.has(name)) {
          const readOnlyTurn = this._turnReadOnly(chat);
          const brainActive = !this.settings().isSubagent ? this.host.brain?.active(chat, { readOnlyTurn }) : null;
          if (!brainActive?.enabled) {
            result = { output: "Brain is not enabled in this chat.", summary: "Not run: " + label, failed: true };
          } else if (this.steers.length) {
            skip = TEXTS.notRunSteered;
            result = { output: skip, summary: "Not run: " + label, failed: true };
          } else if (parsed.problem) {
            result = { output: parsed.problem, summary: "Not run: " + label, failed: true };
          } else if (!isReadOnlyCall(name, parsed.args) && this._readOnlyNow(name, parsed.args)) {
            result = { output: TEXTS.readOnly, summary: "Not run (read-only mode): " + label, failed: true };
          } else if (!isReadOnlyCall(name, parsed.args) && (readOnlyTurn || this._turnReadOnlyNow(name, chat, parsed.args))) {
            result = { output: TEXTS.readOnlyTurn, summary: "Not run (plan/review): " + label, failed: true };
          } else {
            const began = Date.now();
            this.emit({ type: "running", chat: chat.id, id: call.id, label, since: began });
            result = await this.host.brain.runTool(chat, name, parsed.args, signal, { readOnlyTurn });
            this.emit({ type: "ran", chat: chat.id, id: call.id, name, ms: Date.now() - began, failed: !!result.failed, chars: result.output.length });
          }
        } else if (name === "delegate" && this.steers.length) {
          result = { output: SUBAGENT.queued, summary: "Not run (new message): " + label, failed: true };
        } else if (name === "delegate" && (!offeredWorkers || !this._allowDelegate(chat))) {
          result = { output: this.settings().isSubagent ? SUBAGENT.noRecursion : SUBAGENT.disabled, summary: "Not run: " + label, failed: true };
        } else if (name === "delegate" && coordinated && !groupPlan) {
          result = { output: COORDINATION.direct, summary: "Not run · continue directly", failed: true };
        } else if (name === "delegate" && (decision === "full"
          || (!parsed.problem && (!automatic || decision === "run") && batchChars + (automatic?.cost(index) ?? MAX_REPORT_CHARS) > batchLimit))) {
          result = { output: TEXTS.notRunFull, summary: "Not run (batch budget): " + label, failed: true };
        } else if (this.steers.length && !ahead.has(index)) {
          skip = TEXTS.notRunSteered;
          result = { output: skip, summary: "Not run: " + label, failed: true };
        } else if (name !== "delegate" && isReadOnlyCall(name, parsed.args) && batchChars >= batchLimit) {
          // One started beside the others before the limit was reached: its output isn't sent, so never mark a
          // self-read AGENTS.md as delivered; only ancestor rules attached via `keep` survive on the "Not run" message.
          const rawAhead = ahead.has(index) ? await ahead.get(index) : null;
          const aheadRes = /** @type {any} */ (rawAhead)?._deferToTurn ? null : rawAhead;
          if (aheadRes) this.host.commitRules?.(chat, aheadRes, { delivered: false, staleRuleKeys });
          const kept = aheadRes?.keep;
          result = { output: TEXTS.notRunFull, summary: "Not run: " + label, failed: true, ...(kept ? { keep: kept } : {}) };
        } else if (!isReadOnlyCall(name, parsed.args) && name !== "delegate" && standInArgument(parsed.args)) {
          // A note Solder once put in old calls, sent back as the text of a change: never run (it went into a file once).
          result = { output: TEXTS.standInArgument, summary: "Not run: " + label, failed: true };
          refused = true;
        } else if (this._readOnlyNow(name, parsed.args)
          || (!offeredWrites && Object.hasOwn(TOOLS, name) && !isReadOnlyCall(name, parsed.args))) {
          // Read-only mode: a change isn't run, even if the model asks for one it wasn't offered. Looked at now, for
          // each call: your organization can turn it on while an earlier call of this reply is still running.
          result = { output: TEXTS.readOnly, summary: "Not run (read-only mode): " + label, failed: true };
        } else if (this._turnReadOnlyNow(name, chat, parsed.args)) {
          // Turn-scoped read-only (/plan, /review): blocks mutations without touching systemPrompt/tools or busting cache.
          result = { output: TEXTS.readOnlyTurn, summary: "Not run (plan/review): " + label, failed: true };
        } else if (parsed.problem) {
          result = { output: parsed.problem, summary: "Not run: " + label, failed: true };
          refused = true;
        } else if (name === "delegate" && automatic && decision !== "run") {
          result = decision === "duplicate"
            ? { output: TEXTS.repeat, summary: "Not run again: " + label, failed: true }
            : { output: denial(index), summary: "Not run · continue directly", failed: true };
        } else if (seen.has(fingerprint(name, parsed.args))) {
          result = { output: TEXTS.repeat, summary: "Not run again: " + label, failed: true };
        } else if ((name === "move_item" || name === "remove_item")
          && dependencies.blocksMove(name === "move_item" ? parsed.args.from : parsed.args.path)) {
          // A later reset may assume the original is now safely at its
          // destination. Protect both paths until the next reply.
          if (name === "move_item") {
            dependencies.direct(parsed.args.from);
            dependencies.direct(parsed.args.to);
          } else dependencies.direct(parsed.args.path);
          result = { output: TEXTS.notRun, summary: "Not run: " + label, failed: true };
        } else if (GROUPED.has(name) && dependencies.blocksAll()) {
          result = { output: TEXTS.notRun, summary: "Not run: " + label, failed: true };
        } else if (GROUPED.has(name) && dependencies.blocks([parsed.args.path])) {
          result = { output: TEXTS.notRunSameFile, summary: "Not run: " + label, failed: true };
        } else {
          seen.add(fingerprint(name, parsed.args));
          const more = !!editsTo[index] && editsTo.filter((other, at) => other && within[at]).length > 1;
          // This one first (they start in the order asked), then the looks that follow it, to run beside it.
          const started = ahead.get(index);
          if (name === "delegate") attemptedWorker = true;
          const start = () => {
            const readReason = !started && name === "read_file" ? this.host.needsApproval(name, parsed.args) : undefined;
            const work = started ?? this._runOne(chat, call.id, name, parsed.args, label, signal, GROUPED.has(name) ? { group, more } : undefined, checkpoint(index), assignment(index), readReason, settledAt(index), canDeferRules, false, gateOf(index));
            ahead.set(index, work);
            work.catch(() => {});
            if (started || (readReason !== undefined ? !readReason : together(index))) startAhead(index);
            return work;
          };
          if (!started && this.host.prepareReads && (name === "read_file" || name === "find_files")) {
            // Collect contiguous read_file look-ahead candidates so prepareReads resolves all of them asynchronously.
            /** @type {any[]} */
            const readArgs = [];
            for (let at = index; at < calls.length && readArgs.length < READS_AT_ONCE; at++) {
              const n = calls[at].function.name;
              if (!within[at] || parsedAll[at].problem || !TOGETHER.has(n)) break;
              if (n === "read_file") readArgs.push(parsedAll[at].args);
            }
            // Yield before the decision. Stop can finish even if the first folder lookup stalls.
            const launch = await untilStopped(this.host.prepareReads(readArgs, signal), signal);
            if (signal.aborted) result = { output: TEXTS.stoppedRunning, summary: label + " · stopped", failed: true };
            else if (this.steers.length) result = { output: TEXTS.notRunSteered, summary: "Not run: " + label, failed: true };
            else result = await launch(start);
          } else result = await start();
          // Look-ahead sibling discovered async that it needs approval: run it now in its proper request order.
          if (/** @type {any} */ (result)?._deferToTurn) {
            const realWork = this._runOne(chat, call.id, name, parsed.args, label, signal, GROUPED.has(name) ? { group, more } : undefined, checkpoint(index), assignment(index), undefined, settledAt(index), canDeferRules, false, gateOf(index));
            ahead.set(index, realWork);
            realWork.catch(() => {});
            result = await realWork;
          }
          if (/** @type {any} */ (result).declined && !signal.aborted) {
            // A no from you stops everything after it, a read you declined as much as a change.
            skip = TEXTS.notRun;
          } else if (this.steers.length) {
            skip = TEXTS.notRunSteered;
          } else if (result.failed && !isReadOnlyCall(name, parsed.args) && name !== "delegate" && !signal.aborted) {
            // A move or removal that failed stops everything after it. An edit or a write that failed stops only what
            // was built on it.
            if (name !== "edit_file" && name !== "write_file") skip = TEXTS.notRun;
            else dependencies.direct(parsed.args.path);
          }
          if (signal.aborted) skip = TEXTS.notRunStopped;
        }
        if (refused && Object.hasOwn(TOOLS, name) && !READ_ONLY.has(name) && !signal.aborted) {
          // As if it had run and failed: what was built on it is skipped (a reviewer found it went ahead). An edit or write
          // whose file can't be told (arguments that aren't JSON) stops every later change, as any file may be its.
          if (GROUPED.has(name)) dependencies.direct(parsed.args.path);
          else skip = TEXTS.notRun;
        }
        if (ahead.has(index) && parsed.ignored?.length) result = { ...result, output: result.output + ignoredNotice(index) };
        // `keep` (a folder's AGENTS.md, your note) isn't tool output: it survives the result being cut.
        reconcile(index, result);
        if (isEditDelegate(index) && decision !== "duplicate" && !signal.aborted) {
          dependencies.editor(parsed.args.paths, result);
        }
        if (scoutsOnly && automatic?.decision.get(index) === "run" && !result.failed && !result.partial && !signal.aborted) {
          const task = parsed.args.task.trim().replace(/\r\n/g, "\n");
          const prior = this.previousScouts.get(task) || new Set();
          prior.add(parsed.args.resume || "");
          this.previousScouts.set(task, prior);
        }
        let output = fitOutput(index, result.output);
        // Commit deferred rules strictly in request order; never mark a self-read rule file (AGENTS.md) as seen
        // if its body was truncated by resultCap or batch-budget capping so the next read still delivers the rule.
        if (!result.failed && !signal.aborted) {
          const truncated = output !== result.output;
          this.host.commitRules?.(chat, result, { delivered: !truncated, staleRuleKeys });
        }
        // Keep the full 24k excerpt for a single run call, but enforce batchLimit across multiple run calls in one reply
        // while preserving exit status and never telling the model to re-run an already executed command.
        if (name === "run" && result.invocation && runExecuted > 1 && batchChars + output.length > batchLimit) {
          const remaining = Math.max(0, batchLimit - batchChars);
          const nl = output.indexOf("\n");
          const head = nl >= 0 ? output.slice(0, nl) : output;
          const note = "\n[... output truncated to fit reply batch budget; command already executed ...]";
          if (remaining >= head.length + note.length + 200) {
            output = output.slice(0, remaining - note.length).replace(/[\ud800-\udbff]$/, "") + note;
          } else {
            const snippet = nl >= 0 ? output.slice(nl + 1, nl + 1 + 400).replace(/[\ud800-\udbff]$/, "") : "";
            output = head + (snippet ? "\n" + snippet : "") + note;
          }
        }
        batchChars += output.length;
        const hasChanges = Array.isArray(result.changes) && result.changes.length > 0;
        /** @type {Stored} */
        const content = result.keep ? (output ? output + "\n\n" + result.keep : result.keep) : output;
        const message = { role: "tool", tool_call_id: call.id, content,
          meta: { name, label, summary: result.summary, failed: !!result.failed,
            ...(name === "run_tests" || name === "run" ? { testStep: crypto.randomUUID(), invocation: result.invocation } : {}),
            ...(groupPlan && result.partial ? { partial: true } : {}),
            ...(name === "delegate" && result.worker ? { worker: result.worker } : {}),
            ...(settings.isSubagent ? { observed: { ...result.observed, resultCut: result.output.length > resultCap } } : {}),
            ...(result.keep ? { keep: result.keep } : {}),
            ...(result.ms !== undefined ? { ms: result.ms } : {}),
            ...(result.change ? { change: result.change } : {}),
            ...(hasChanges ? { changes: result.changes } : {}) } };
        chat.messages.push(message);
        added.push(message);
        gateOf(index).resolve(!skip && !signal.aborted && !this.steers.length);
        emittedLive.delete(index);
        resolvedChars.delete(index);
        committedCaps.delete(index);
        heldDone.delete(index);
        currentIndex = index + 1;
        promoteHeld();
        if (groupPlan && index === calls.length - 1) {
          // Save even a failed last sibling before waiting for the optional review.
          const evidence = groupPlan.evidence(added);
          const recorded = message.content + "\n\n" + evidence.summary + "\n\n";
          if (groupPlan.grant.review && evidence.samples.length && !signal.aborted) {
            message.content = recorded + COORDINATION.pending;
            message.meta.summary = result.summary + " · combined check outstanding";
            await this._save(chat);
            this.emit({ type: "message", chat: chat.id });
          }
          const check = await coordination.review(groupPlan, evidence, signal,
            () => this.host.reviewSystem ? this.host.reviewSystem(chat, signal) : this.host.systemPrompt(chat, { signal }),
            (request) => this._reviewOnce(chat, request, groupPlan));
          message.content = recorded + check.body;
          if (groupChips) groupChips[0] = "Coordinate · " + check.status + (evidence.incomplete ? " · evidence gaps" : "");
          message.meta.summary = check.status + (evidence.incomplete ? " · evidence gaps" : "") + " · " + result.summary;
          this.emit({ type: "combined", chat: chat.id, id: call.id });
        }
        // Save immediately after file mutations (including delegated subagent edits, so Undo survives a crash) or abort.
        if (result.change || hasChanges || signal.aborted) { await this._save(chat); batchDirty = false; }
        else batchDirty = true;
        this.emit({ type: "message", chat: chat.id });
      }
    } catch (error) {
      failure.abort();
      closeOpenGates();
      // Even saving/emitting can fail mid-batch. Drain before _settle, keeping wire order.
      for (let at = added.length; at < calls.length; at++) {
        const call = calls[at];
        const name = call.function.name;
        const label = labelOf(name, parsedAll[at].args);
        const work = ahead.get(at);
        const settledWork = await work?.catch(() => null);
        const result = reconcile(at, (settledWork && !/** @type {any} */ (settledWork)._deferToTurn ? settledWork : null) || {
          output: assistant.meta?.pendingChanges?.[at] ? TEXTS.recovered : TEXTS.notRunFailed, summary: "Interrupted: " + label, failed: true,
        });
        chat.messages.push({ role: "tool", tool_call_id: call.id,
          content: capped(result.output, resultCap) + (result.keep ? "\n\n" + result.keep : ""),
          meta: { name, label, summary: result.summary, failed: !!result.failed,
            change: result.change, ...(result.changes?.length ? { changes: result.changes } : {}), keep: result.keep, ms: result.ms } });
      }
      throw checkpointFailure || error;
    }
    if (checkpointFailure) throw checkpointFailure;
    // Close once for the whole proposal, including malformed-only batches.
    // Each call still gets its own validation, policy or budget result.
    if (automatic && evaluatedProposal && !attemptedWorker && !signal.aborted && !cutOff && !this.steers.length
      && ![...automatic.decision.values()].includes("full")) {
      const task = chat.messages[taskStart(chat)];
      if (task?.role === "user") { (task.meta ??= {}).workersClosed = true; batchDirty = true; }
    }
    // A file's problems still waiting (its later change failed or didn't run) go with its last edit or write that ran.
    let settled = false;
    for (const left of this.host.settleEdits ? await this.host.settleEdits(group) : []) {
      const message = [...added].reverse().find((m) => GROUPED.has(m.meta?.name) && !m.meta.failed
        && editsTo[calls.findIndex((c) => c.id === m.tool_call_id)] === pathKey(left.path));
      if (!message) continue;
      const keepSuffix = message.meta?.keep ? "\n\n" + message.meta.keep : "";
      if (keepSuffix && message.content.endsWith(keepSuffix)) {
        message.content = message.content.slice(0, -keepSuffix.length) + left.text + keepSuffix;
      } else {
        message.content += left.text;
      }
      message.meta.summary += left.summary;
      settled = true;
    }
    if (settled) {
      batchDirty = true;
      this.emit({ type: "message", chat: chat.id });
    }
    // A file read/outlined/checked again, overwritten whole, or edited after a miss: cut stale earlier copies on
    // uncached gateways. When prompt caching is active, leave earlier messages untouched so the KV prefix cache stays hot.
    const preserveNow = epochCacheSettings(chat, this.settings()).cacheDiscount === "on";
    if (!preserveNow && added.some((m) => SUPERSEDE_TOOLS.has(m.meta?.name) && !m.meta.failed) && supersedeReads(chat)) batchDirty = true;
    // Notes ride on the last result: the step limit near, and anything you typed meanwhile.
    const last = added[added.length - 1];
    if (last && unread) {
      // Kept beside the result, not in it: the Assist rendering says it after the results (assistOutbound).
      last.meta.unread = unread;
      last.meta.summary += " · a later request couldn't be used, and wasn't run";
      batchDirty = true;
    }
    if (last) {
      const reminders = [];
      // A Tool-lane reply that read several files: the edits that follow came one a reply (seven steps for five files,
      // each resending the chat), so the model is told once a task that independent ones can go together.
      if (!signal.aborted && this._groupCue(chat, calls, added, parsedAll)) { reminders.push(TEXTS.groupChanges); last.meta.groupCue = true; }
      if (roundsLeft <= WRAP_UP_ROUNDS && !signal.aborted) reminders.push(TEXTS.wrapUp(roundsLeft)); // not on a step you stopped
      let steerContent = "";
      if (this.steers.length && !signal.aborted) {
        const { text, content } = this._takeSteer();
        steerContent = content;
        last.meta.steer = text;
        this.emit({ type: "steer-sent", chat: chat.id, text });
      }
      if (reminders.length || steerContent) {
        const prevKeep = typeof last.meta?.keep === "string" && last.meta.keep ? last.meta.keep : "";
        let body = last.content;
        let hadTrailingKeep = false;
        if (prevKeep) {
          if (body === prevKeep) { body = ""; hadTrailingKeep = true; }
          else if (body.endsWith("\n\n" + prevKeep)) { body = body.slice(0, body.length - prevKeep.length - 2); hadTrailingKeep = true; }
        }
        if (reminders.length) {
          const rem = reminders.join("\n\n");
          body = body ? body + "\n\n" + rem : rem;
        }
        const nextKeep = [prevKeep, steerContent].filter(Boolean).join("\n\n");
        if (steerContent) last.meta.keep = nextKeep;
        if (hadTrailingKeep) {
          last.content = body ? body + "\n\n" + nextKeep : nextKeep;
        } else {
          last.content = [body, steerContent].filter(Boolean).join("\n\n");
        }
        batchDirty = true;
      }
    }
    if (batchDirty) await this._save(chat);
    if (this.refusedGroups >= 2) throw new Error("Two delegate batches could not run. This turn allows one coordination proposal. Inspect any changes and continue directly without /coordinate.");
    const editorsUnavailable = !offeredWrites || this.settings().readOnly || this._turnReadOnly(chat);
    return !!automatic && !cutOff && !attemptedWorker && !last?.meta?.steer
      && calls.every(call => call.function.name === "delegate")
      && (!this._allowDelegate(chat) || (editorsUnavailable && calls.every((_, i) => isEditDelegate(i))));
  }

  /**
   * Handle a reply containing one or more `ask_user` calls (Alloy 3.2.29 parity).
   * Non-`ask_user` siblings never execute; valid 1..5 batches present cards sequentially with immediate per-card
   * persistence, duplicate-skip suppression within the turn, clean Stop/Steer handling, and a single continuation.
   * @param {Chat} chat @param {any[]} calls @param {{args: any, problem?: string}[]} parsedAll
   * @param {boolean} cutOff @param {number} roundsLeft @param {AbortSignal} signal
   * @param {boolean} assistLane @param {boolean} offeredAsk
   */
  async _askBatch(chat, calls, parsedAll, cutOff, roundsLeft, signal, assistLane, offeredAsk) {
    const settings = this.settings();
    const askIndices = calls.map((c, i) => (c.function.name === ASK_TOOL_NAME ? i : -1)).filter((i) => i >= 0);
    const total = askIndices.length;
    const eligible = offeredAsk && !assistLane && !settings.isSubagent && settings.interactive !== false;
    const validBatch = eligible && total >= 1 && total <= MAX_CARDS && !cutOff && askIndices.every((i) => !parsedAll[i].problem);
    /** @type {Stored[]} */
    const added = [];
    let batchDirty = false;

    if (!validBatch) {
      const askError = !eligible ? ASK.unavailable : ASK.invalid;
      const askSummary = !eligible ? "Question unavailable" : "Invalid question";
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        const name = call.function.name;
        const label = labelOf(name, parsedAll[i].args);
        const isAsk = name === ASK_TOOL_NAME;
        /** @type {Stored} */
        const message = {
          role: "tool",
          tool_call_id: call.id,
          content: isAsk ? askError : ASK.pendingSibling,
          meta: { name, label, summary: isAsk ? askSummary : "Not run: " + label, failed: true },
        };
        chat.messages.push(message);
        added.push(message);
        batchDirty = true;
      }
    } else {
      let cardNumber = 0;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        const name = call.function.name;
        const parsed = parsedAll[i];
        const label = labelOf(name, parsed.args);
        if (name !== ASK_TOOL_NAME) {
          /** @type {Stored} */
          const sibling = {
            role: "tool",
            tool_call_id: call.id,
            content: ASK.pendingSibling,
            meta: { name, label, summary: "Not run: " + label, failed: true },
          };
          chat.messages.push(sibling);
          added.push(sibling);
          batchDirty = true;
          continue;
        }
        cardNumber++;
        const norm = parsed.args;
        const key = canonicalKey(norm);

        if (signal.aborted || this.steers.length || this.skippedQuestions.has(key)) {
          /** @type {import("./asks.js").AskResult} */
          const immediateResult = signal.aborted || this.steers.length ? { status: "cancelled" } : { status: "skipped" };
          const immediateContent = signal.aborted ? ASK.cancelled
            : this.steers.length ? TEXTS.notRunSteered
            : formatToolOutput(norm, immediateResult);
          const immediateFailed = immediateResult.status === "cancelled";
          const record = buildRecord(norm, cardNumber, total, immediateResult);
          /** @type {Stored} */
          const message = {
            role: "tool",
            tool_call_id: call.id,
            content: immediateContent,
            meta: { name: ASK_TOOL_NAME, label, summary: formatSummary(record), failed: immediateFailed, ask: record },
          };
          chat.messages.push(message);
          added.push(message);
          await this._save(chat);
          batchDirty = false;
          this.emit({ type: "message", chat: chat.id });
          continue;
        }

        const approvalId = crypto.randomUUID();
        const asked = Date.now();
        /** @type {() => {answerPromise: Promise<any>, finishAck: (res: {ok: boolean, error?: string}) => void}} */
        const armWait = () => {
          /** @type {(res: {ok: boolean, error?: string}) => void} */
          let finishAck = () => {};
          const settled = new Promise((r) => { finishAck = r; });
          this.approvalSettled.set(approvalId, settled);
          const answerPromise = new Promise((resolve) => { this.approvals.set(approvalId, resolve); });
          return { answerPromise, finishAck };
        };
        let wait = armWait();
        this.emit({
          type: "approval",
          kind: ASK_TOOL_NAME,
          chat: chat.id,
          id: approvalId,
          callId: call.id,
          name: ASK_TOOL_NAME,
          label,
          index: cardNumber,
          total,
          question: norm.question,
          mode: norm.mode,
          options: norm.options,
          ...(norm.recommended !== undefined ? { recommended: norm.recommended } : {}),
        });

        for (;;) {
          const answer = await wait.answerPromise;
          // Check a valid submitted user decision BEFORE signal.aborted so a decision that won the race
          // against Stop/dispose is durably committed while only remaining cards cancel.
          const isSubmitted = answer.decision === "answer" || answer.decision === "skip";
          const checked = isSubmitted
            ? validateAnswer(
                norm,
                answer.decision,
                Array.isArray(answer.selected) ? answer.selected : [],
                typeof answer.text === "string" ? answer.text : "",
              )
            : null;
          let userCommitted = false;
          /** @type {import("./asks.js").AskResult} */
          let result;
          let content = "";
          let failed = false;
          if (checked && checked.ok) {
            userCommitted = true;
            result = checked.result;
            content = formatToolOutput(norm, result);
            failed = false;
          } else if (signal.aborted) {
            result = { status: "cancelled" };
            content = ASK.cancelled;
            failed = true;
          } else if (answer.decision === "withdrawn") {
            result = { status: "cancelled" };
            content = TEXTS.notRunSteered;
            failed = true;
          } else {
            result = { status: "cancelled" };
            content = ASK.cancelled;
            failed = true;
          }

          const record = buildRecord(norm, cardNumber, total, result);
          /** @type {Stored} */
          const message = {
            role: "tool",
            tool_call_id: call.id,
            content,
            meta: { name: ASK_TOOL_NAME, label, summary: formatSummary(record), failed, ask: record },
          };
          chat.messages.push(message);
          added.push(message);

          try {
            // Durable checkpoint MUST succeed BEFORE emitting approval-done or sending ask-ack ok:true.
            await this._save(chat);
            batchDirty = false;
            if (userCommitted && result.status === "skipped") this.skippedQuestions.add(key);
            this.waited = (this.waited || 0) + (Date.now() - asked);
            this.approvalSettled.delete(approvalId);
            this.emit({ type: "approval-done", chat: chat.id, id: approvalId, decision: answer.decision });
            wait.finishAck(userCommitted ? { ok: true } : { ok: false, error: "This question is no longer active." });
            this.emit({ type: "message", chat: chat.id });
            break;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : "Could not save your answer.";
            if (userCommitted) {
              // Roll back the unsaved in-memory message so the live card stays open and the user can retry.
              chat.messages.pop();
              added.pop();
              if (!signal.aborted && !this.steers.length) {
                const prevAck = wait.finishAck;
                // Re-arm BEFORE resolving the failed ack so an immediate retry finds the active approval resolver.
                wait = armWait();
                prevAck({ ok: false, error: errMsg });
                continue;
              }
              // Stop or Steer arrived while the failing save was in flight: settle cleanly.
              const cancelRes = /** @type {const} */ ({ status: "cancelled" });
              const cancelRec = buildRecord(norm, cardNumber, total, cancelRes);
              const cancelMsg = {
                role: "tool",
                tool_call_id: call.id,
                content: signal.aborted ? ASK.cancelled : TEXTS.notRunSteered,
                meta: { name: ASK_TOOL_NAME, label, summary: formatSummary(cancelRec), failed: true, ask: cancelRec },
              };
              chat.messages.push(cancelMsg);
              added.push(cancelMsg);
              this.waited = (this.waited || 0) + (Date.now() - asked);
              this.approvalSettled.delete(approvalId);
              this.emit({ type: "approval-done", chat: chat.id, id: approvalId, decision: signal.aborted ? "decline" : "withdrawn" });
              wait.finishAck({ ok: false, error: errMsg });
              await this._save(chat).catch(() => {});
              this.emit({ type: "message", chat: chat.id });
              break;
            }
            this.waited = (this.waited || 0) + (Date.now() - asked);
            this.approvalSettled.delete(approvalId);
            this.emit({ type: "approval-done", chat: chat.id, id: approvalId, decision: answer.decision });
            wait.finishAck({ ok: false, error: errMsg });
            throw err;
          }
        }
      }
    }

    const last = added[added.length - 1];
    if (last) {
      if (roundsLeft <= WRAP_UP_ROUNDS && !signal.aborted) {
        // Keep round-limit reminders separate from ask_user protocol JSON payloads.
        last.meta.afterBatchNote = TEXTS.wrapUp(roundsLeft);
        batchDirty = true;
      }
      if (this.steers.length && !signal.aborted) {
        const { text, content: steerContent } = this._takeSteer();
        last.meta.steer = text;
        last.meta.keep = [last.meta.keep, steerContent].filter(Boolean).join("\n\n");
        const isProtocolJson = !!(last.meta?.ask && (last.meta.ask.status === "answered" || last.meta.ask.status === "skipped"));
        if (isProtocolJson) {
          last.meta.afterBatchNote = [last.meta.afterBatchNote, steerContent].filter(Boolean).join("\n\n");
        } else {
          last.content += "\n\n" + steerContent;
        }
        this.emit({ type: "steer-sent", chat: chat.id, text });
        batchDirty = true;
      }
    }
    if (batchDirty) {
      await this._save(chat);
      this.emit({ type: "message", chat: chat.id });
    }
  }

  /**
   * Whether a reply's results get TEXTS.groupChanges: the Tool lane, changes allowed, a reply that only looked and read
   * GROUP_CUE_FILES or more different files (reads that worked), and not yet said in this task.
   * @param {Chat} chat @param {any[]} calls @param {Stored[]} added @param {{args: any}[]} parsedAll
   */
  _groupCue(chat, calls, added, parsedAll) {
    const settings = this.settings();
    if (settings.readOnly || this._turnReadOnly(chat) || laneOf(modelOf(chat, settings), settings) === "assist") return false;
    if (!calls.every((call) => READ_ONLY.has(call.function.name))) return false;
    // A read that waits (the reply's results were full), was declined or not run: getting it comes next, not changes.
    if (added.some((m) => /^(Not run|Declined)/.test(String(m.meta?.summary)))) return false;
    const read = new Set(added.filter((m) => m.meta?.name === "read_file" && !m.meta.failed)
      .map((m) => pathKey(parsedAll[calls.findIndex((c) => c.id === m.tool_call_id)]?.args?.path)).filter(Boolean));
    if (read.size < GROUP_CUE_FILES) return false;
    return !chat.messages.slice(taskStart(chat)).some((m) => m.meta?.groupCue);
  }

  /** One optional request while the parent holds its slot. Do not enter _patient or
   * disturb the parent's context and cache gauges. @param {Chat} chat @param {any} request
   * @param {NonNullable<ReturnType<typeof coordination.prepare>>} group */
  async _reviewOnce(chat, request, group) {
    const effort = this._turnEffort(chat, this.settings());
    const valid = () => {
      const s = this.settings();
      return !request.signal.aborted && !this.steers.length && this._allowDelegate(chat) && !s.readOnly && !this._turnReadOnly(chat)
        && request.model && modelOf(chat, s) === request.model && laneOf(request.model, s) === "tool"
        && (!s.modelAllowed || s.modelAllowed(request.model)) && this._turnEffort(chat, s) === effort
        && group.current(this.host.editScope);
    };
    if (!valid()) return null;
    this.emit({ type: "reviewing", chat: chat.id });
    let billed;
    try {
      billed = await this.client.reply({ ...request, effort, beforeSend: () => {
        if (!valid()) throw new Error(TEXTS.targetChanged);
      } });
      return billed;
    } catch (error) {
      billed = /** @type {any} */ (error);
      throw error;
    } finally {
      const u = billed?.usage;
      const used = u?.total_tokens || ((u?.prompt_tokens || 0) + (u?.completion_tokens || 0));
      chat.usage.subagentTokens = (chat.usage.subagentTokens || 0) + used;
      chat.usage.tokens += used;
      this.answerTokens += used;
      this.emit({ type: "usage", chat: chat.id, answer: this.answerTokens, total: chat.usage.tokens, prompt: 0, credits: billed?.credits });
    }
  }

  /** Omit chat only when admitting a new task, before its message exists. @param {Chat} [chat] */
  _allowDelegate(chat) {
    return allowsDelegation(chat, this.settings());
  }

  /** Whether this tool call changes files or Brain pages and read-only mode is on, as the settings are this moment. @param {string} name @param {any} [args] */
  _readOnlyNow(name, args) {
    return (Object.hasOwn(TOOLS, name) || BRAIN_TOOL_NAMES.has(name)) && !isReadOnlyCall(name, args) && !!this.settings().readOnly;
  }

  /** Whether the current task (/plan or /review) is turn-scoped read-only (persists across Resume). @param {Chat} chat */
  _turnReadOnly(chat) {
    return !!chat.messages[taskStart(chat)]?.meta?.readOnlyTurn;
  }

  /** Whether this tool call changes files or Brain pages during a turn-scoped read-only workflow. @param {string} name @param {Chat} chat @param {any} [args] */
  _turnReadOnlyNow(name, chat, args) {
    return (Object.hasOwn(TOOLS, name) || BRAIN_TOOL_NAMES.has(name)) && !isReadOnlyCall(name, args) && this._turnReadOnly(chat);
  }

  /** Effective reasoning effort for this turn: respects org lock and never downgrades a higher chat effort. @param {Chat} chat @param {any} settings */
  _turnEffort(chat, settings) {
    const base = effortOf(settings.effortLocked ? settings.effort : chat.effort || settings.effort);
    if (settings.effortLocked) return base;
    const boost = chat.messages[taskStart(chat)]?.meta?.effort;
    return boost ? higherEffort(base, boost) : base;
  }

  /**
   * The approval ID is fresh even if the provider recycles tool call IDs.
   * A declined run stays declined through Resume on the same user task.
   * @param {Chat} chat @param {string} callId @param {any} args @param {string} label @param {AbortSignal} signal
   * @returns {Promise<ToolResult>}
   */
  async _runTests(chat, callId, args, label, signal) {
    const current = () => !signal.aborted && !this.steers.length && allowsTests(chat, this.settings());
    const stopped = () => !signal.aborted && this.steers.length
      ? { failed: true, summary: "Tests skipped after your message", output: TESTS.steered }
      : { failed: true, summary: "Tests not run", output: signal.aborted ? TEXTS.notRunStopped : TESTS.changed };
    if (!current()) return stopped();
    const plan = this.host.prepareTests?.(chat, args);
    if (!plan) return stopped();
    let remember = false;
    let note = "";
    if (!plan.allowed) {
      const id = crypto.randomUUID();
      const asked = Date.now();
      const answer = await new Promise(resolve => {
        this.approvals.set(id, resolve);
        this.pendingExecution = { id, name: "run_tests" };
        this.emit({ type: "approval", chat: chat.id, id, callId, name: "run_tests", args, label, command: plan.command, cwd: plan.cwd,
          reason: "Run only trusted tests and imports. Code runs outside Undo. Node grants folder reads only, no writes or child processes. Failed or incomplete runs can send 4,800 characters of output to the model." });
      });
      this.pendingExecution = undefined;
      this.waited = (this.waited || 0) + Date.now() - asked;
      this.emit({ type: "approval-done", chat: chat.id, id, decision: answer.decision });
      if (signal.aborted || answer.decision === "withdrawn") return stopped();
      note = typeof answer.note === "string" ? answer.note.trim() : "";
      if (answer.decision !== "allow") {
        declineExecution(chat, "testsDeclined");
        return { failed: true, summary: "Tests declined" + (note ? " · with your note" : ""), output: TESTS.declined,
          ...(note ? { keep: TEXTS.userNote(note) } : {}) };
      }
      remember = answer.remember === true;
    }
    if (!current()) {
      const s = stopped();
      return note && !signal.aborted && !this.steers.length
        ? { ...s, keep: TEXTS.userNote(note), summary: s.summary + " · with your note" }
        : s;
    }
    const began = Date.now();
    this.emit({ type: "running", chat: chat.id, id: callId, label, since: began });
    let result;
    try { result = await plan.execute(remember, signal, current); }
    catch { result = stopped(); }
    const ms = Date.now() - began;
    if (result.output === TESTS.changed && !current()) result = stopped();
    if (note) {
      result = {
        ...result,
        keep: [result.keep, TEXTS.userNote(note)].filter(Boolean).join("\n\n"),
        summary: result.summary + " · with your note",
      };
    }
    this.emit({ type: "ran", chat: chat.id, id: callId, name: "run_tests", ms, failed: !!result.failed, chars: result.output.length });
    return { ...result, ms, invocation: { command: plan.command, cwd: plan.cwd, repeat: plan.allowed } };
  }

  /**
   * One general command, asked about unless remembered in this chat. Declining declines only this command
   * and passes any optional user reason back to the model so it can adjust and continue.
   * @param {Chat} chat @param {string} callId @param {any} args @param {string} label @param {AbortSignal} signal
   * @returns {Promise<ToolResult>}
   */
  async _runCommand(chat, callId, args, label, signal) {
    const current = () => !signal.aborted && !this.steers.length && allowsRun(chat, this.settings());
    const stopped = () => !signal.aborted && this.steers.length
      ? { failed: true, summary: "Command not run after your message", output: RUN.steered }
      : { failed: true, summary: "Command not run", output: signal.aborted ? TEXTS.notRunStopped : RUN.changed };
    if (!current()) return stopped();
    let problem = "", detail = "";
    const plan = this.host.prepareCommand?.(chat, args, (code, info = "") => { problem = code; detail = info; });
    if (!plan) {
      if (!current() || !Object.hasOwn(RUN.problems, problem)) return stopped();
      const reason = RUN.problems[/** @type {keyof typeof RUN.problems} */ (problem)];
      return { failed: true, summary: reason.summary, output: detail ? `${reason.output} (${detail})` : reason.output };
    }
    const repeatable = plan.repeatable !== false;
    const allowed = plan.allowed === true && repeatable;
    const explanation = normalizeExplanation(typeof plan.explanation === "string" ? plan.explanation : args?.explanation);
    let remember = false;
    let note = "";
    if (!allowed) {
      const id = crypto.randomUUID();
      const asked = Date.now();
      const answer = await new Promise(resolve => {
        this.approvals.set(id, resolve);
        this.pendingExecution = { id, name: "run" };
        this.emit({ type: "approval", chat: chat.id, id, callId, name: "run", args, label, command: plan.command, cwd: plan.cwd, repeatable,
          ...(explanation ? { explanation } : {}),
          reason: "Runs in your workspace with your account's permissions, outside Undo. Up to 24,000 characters of output are sent to the model." });
      });
      this.pendingExecution = undefined;
      this.waited = (this.waited || 0) + Date.now() - asked;
      this.emit({ type: "approval-done", chat: chat.id, id, decision: answer.decision });
      if (signal.aborted || answer.decision === "withdrawn") return stopped();
      note = typeof answer.note === "string" ? answer.note.trim() : "";
      if (answer.decision !== "allow") {
        const declinedText = RUN.declined(note);
        return /** @type {any} */ ({
          failed: true,
          declined: true,
          summary: "Command declined" + (note ? " · with your note" : ""),
          output: note ? "" : declinedText,
          ...(note ? { keep: declinedText } : {}),
        });
      }
      remember = repeatable && answer.remember === true;
    }
    if (!current()) {
      const s = stopped();
      return note && !signal.aborted && !this.steers.length
        ? { ...s, keep: TEXTS.userNote(note), summary: s.summary + " · with your note" }
        : s;
    }
    let startedAt = 0;
    /** @type {ToolResult} */
    let result;
    const wait = new AbortController();
    this.commandWait = wait;
    try {
      this.emit({ type: "command-queued", chat: chat.id, id: callId, label, repeat: allowed });
      result = await plan.execute(remember, AbortSignal.any([signal, wait.signal]), current, {
        approved: !allowed,
        started: () => {
          this.commandWait = undefined;
          startedAt = Date.now();
          this.emit({ type: "running", chat: chat.id, id: callId, label, since: startedAt, repeat: allowed });
        },
      });
    } catch {
      result = wait.signal.aborted ? stopped()
        : signal.aborted ? { failed: true, summary: "Command stopped", output: RUN.stopped }
        : { failed: true, summary: "Command result unknown", output: RUN.unknown };
    } finally {
      this.commandWait = undefined;
    }
    const ms = startedAt > 0 ? Math.max(0, Date.now() - startedAt) : undefined;
    if (result.output === RUN.changed && !current()) result = stopped();
    else if (signal.aborted && !result.failed) result = { ...result, failed: true, summary: result.summary + " · stopped" };
    if (note) {
      result = {
        ...result,
        keep: [result.keep, TEXTS.userNote(note)].filter(Boolean).join("\n\n"),
        summary: result.summary + " · with your note",
      };
    }
    this.emit({ type: "ran", chat: chat.id, id: callId, name: "run", ms: ms ?? 0, failed: !!result.failed, chars: result.output.length });
    return { ...result, ...(ms !== undefined ? { ms } : {}), invocation: { command: plan.command, cwd: plan.cwd, repeat: allowed, kind: "run" } };
  }

  /** One call: asked about first when it must be, then run. @returns {Promise<ToolResult>} */
  async _runOne(/** @type {Chat} */ chat, /** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args,
    /** @type {string} */ label, /** @type {AbortSignal} */ signal, /** @type {{group: string, more: boolean} | undefined} */ edit,
    /** @type {(change: any, snapshot?: {before:string, after:string}) => Promise<void>} */ onChange,
    /** @type {(import("./coordination.js").Scope & {model:string}) | undefined} */ exactScope = undefined,
    /** @type {string | null | undefined} */ readReason = undefined,
    /** @type {((result: ToolResult) => {fit: boolean, output?: string, after?: () => void}) | undefined} */ onSettled = undefined,
    /** @type {boolean} */ deferRules = false,
    /** @type {boolean} */ lookAhead = false,
    /** @type {{resolve: (ok: boolean) => void} | undefined} */ admissionGate = undefined,
    /** @type {Promise<boolean> | undefined} */ waitEarlier = undefined) {
    let reason;
    const asyncApproval = name === "read_file" && !readReason ? this.host.needsApprovalAsync?.(name, args) : undefined;
    if (asyncApproval) {
      const checked = await untilStopped(asyncApproval, signal);
      if (checked === STOPPED || signal.aborted) {
        admissionGate?.resolve(false);
        return { output: TEXTS.stoppedRunning, summary: label + " · stopped", failed: true };
      }
      if (this.steers.length) {
        admissionGate?.resolve(false);
        return lookAhead
          ? /** @type {any} */ ({ _deferToTurn: true, output: "", summary: "" })
          : { output: TEXTS.notRunSteered, summary: "Not run: " + label, failed: true };
      }
      reason = checked;
      // Never pop an out-of-order approval card from a look-ahead sibling; leave its gate open so later siblings wait
      // until this call reaches its proper request turn and the user allows or declines it.
      if (reason && lookAhead) return /** @type {any} */ ({ _deferToTurn: true, output: "", summary: "" });
    } else {
      reason = name === "read_file" && readReason !== undefined ? readReason : this.host.needsApproval(name, args);
    }
    if (lookAhead && waitEarlier) {
      const earlierOk = await untilStopped(waitEarlier, signal);
      if (earlierOk === STOPPED || signal.aborted) {
        admissionGate?.resolve(false);
        return { output: TEXTS.stoppedRunning, summary: label + " · stopped", failed: true };
      }
      if (!earlierOk || this.steers.length) {
        admissionGate?.resolve(false);
        return /** @type {any} */ ({ _deferToTurn: true, output: "", summary: "" });
      }
    }
    const stamp = reason || name === "move_item" || name === "remove_item" ? this.host.approvalStamp?.(name, args) : undefined;
    let note = "";
    if (reason) {
      if (this.steers.length) {
        admissionGate?.resolve(false);
        return { output: TEXTS.notRunSteered, summary: "Not run: " + label, failed: true };
      }
      const asked = Date.now();
      const answer = await new Promise((resolve) => {
        this.approvals.set(id, resolve);
        this.emit({ type: "approval", chat: chat.id, id, name, args, reason, label });
      });
      this.waited = (this.waited || 0) + (Date.now() - asked); // waiting on you isn't working
      this.emit({ type: "approval-done", chat: chat.id, id, decision: answer.decision });
      // Stop answers open cards with "decline": that's a stop, not the user saying no.
      if (signal.aborted) { admissionGate?.resolve(false); return { output: TEXTS.notRunStopped, summary: "Not run: " + label, failed: true }; }
      if (answer.decision === "withdrawn" || (answer.decision === "allow" && this.steers.length)) {
        admissionGate?.resolve(false);
        return { output: TEXTS.notRunSteered, summary: "Not run: " + label, failed: true };
      }
      note = (answer.note || "").trim();
      // Read-only mode came on while this waited for your answer: Allow doesn't run it.
      if (answer.decision === "allow" && this._readOnlyNow(name, args)) { admissionGate?.resolve(false); return { output: TEXTS.readOnly, summary: "Not run (read-only mode): " + label, failed: true }; }
      if (answer.decision === "allow" && this._turnReadOnlyNow(name, chat, args)) { admissionGate?.resolve(false); return { output: TEXTS.readOnlyTurn, summary: "Not run (plan/review): " + label, failed: true }; }
      if (answer.decision !== "allow") {
        admissionGate?.resolve(false);
        return { output: TEXTS.declined, ...(note ? { keep: TEXTS.userNote(note) } : {}),
          summary: "Declined: " + label + (note ? " · with your note" : ""), failed: true, declined: true };
      }
    }
    admissionGate?.resolve(true);
    const began = Date.now();
    this.emit({ type: "running", chat: chat.id, id, label, since: began });
    let result;
    try {
      const work = this.host.runTool(name, args, { chat, signal, callId: id, edit, reason, stamp, waitedApproval: !!reason, onChange, exactScope,
        ...(deferRules && typeof this.host.commitRules === "function" && isReadOnlyCall(name, args) ? { deferRules: true } : {}),
        mayStart: () => !this.steers.length });
      // Stop ends the wait for a read-only call at once; mutating calls (including edit subagents) finish unwinding so Undo keeps every backup.
      result = name !== "delegate" && isReadOnlyCall(name, args) ? await untilStopped(work, signal) : await work;
      if (result === STOPPED) result = { output: TEXTS.stoppedRunning, summary: label + " · stopped", failed: true };
    } catch (error) {
      result = { output: "Error: " + (error instanceof Error ? error.message : String(error)), summary: label + " failed", failed: true };
    }
    if (name === "delegate" && result.workerTokens && result.workerTokens > 0) {
      this.answerTokens += result.workerTokens;
      this.emit({ type: "usage", chat: chat.id, answer: this.answerTokens, total: chat.usage.tokens, prompt: 0 });
    }
    result = { ...result, ms: Date.now() - began };
    if (note) {
      result = { ...result, keep: [result.keep, TEXTS.userNote(note)].filter(Boolean).join("\n\n"),
        summary: result.summary + " · with your note" };
    }
    const settled = onSettled?.(result);
    const rawOut = settled?.output ?? String(result.output || "");
    if (settled && !settled.fit) {
      this.emit({ type: "ran", chat: chat.id, id, name, ms: result.ms, failed: !!result.failed, chars: rawOut.length, uncertain: true });
    } else {
      const liveOut = name === "delegate" ? "" : result.keep ? rawOut + "\n\n" + result.keep : rawOut;
      this.emit({ type: "ran", chat: chat.id, id, name, ms: result.ms, failed: !!result.failed, chars: rawOut.length,
        summary: result.summary, hasOutput: !!liveOut,
        ...(liveOut ? { output: liveOut.length > 6_000 ? liveOut.slice(0, 6_000) + "\n…" : liveOut } : {}) });
    }
    settled?.after?.();
    return result;
  }

  /**
   * One reply, retrying only what's worth it. The gateway already retried busy answers (429, 503) on its
   * backoff; what's left here is one resend of a failure the model may have seen (a reset, a timeout),
   * and one of an empty reply to a tool result, with a note. Each resend is billed in full, so no more.
   * Once any words have reached the user, nothing is resent: they're kept, and Resume carries on.
   * `side`: not part of the chat (the summary request), so nothing streams to the panel.
   * @param {Chat} chat @param {any} request @param {boolean} [side]
   * @param {number} [reserve] Estimated room for the request that will use a worker summary.
   */
  async _patient(chat, request, side = false, reserve = 0) {
    // An image-bearing request may already have been billed when the connection fails.
    if (request.messages.some((/** @type {any} */ m) => Array.isArray(m.content)
        && m.content.some((/** @type {any} */ p) => p.type === "image_url"))) request = { ...request, noUncertainRetry: true };
    const { brainSnapshot = null, ...baseRequest } = request;
    request = baseRequest;
    const prevBeforeAttempt = request.beforeAttempt;
    const revalidateBrain = !side && !this.settings().isSubagent && this.host.brain?.revalidate
      ? () => this.host.brain.revalidate(chat, brainSnapshot)
      : null;
    if (revalidateBrain) {
      request = {
        ...request,
        beforeAttempt: () => { revalidateBrain(); prevBeforeAttempt?.(); },
      };
    }
    let uncertainTried = false;
    let emptyTried = false;
    const budgeted = !request.assist && this.settings().isSubagent;
    for (;;) {
      // Estimate before dispatch, reconcile with returned usage. Missing usage
      // leaves the estimate charged to this guard only, never to billing totals.
      const estimateNext = budgeted ? Math.ceil((estimateMessages(request.messages) +
        estimate(JSON.stringify(request.tools || []))) * (chat.tokenRatio || 1)) : 0;
      if (budgeted) {
        if ((chat.workerBudget?.used || 0) + this.workerPromptTokens + estimateNext + reserve > WORKER_PROMPT_BUDGET) throw new Error(SUBAGENT.promptBudget);
        this.workerPromptTokens += estimateNext;
      }
      const reconcileUsage = (/** @type {any} */ usage) => {
        if (budgeted && usage?.prompt_tokens > 0) this.workerPromptTokens += Number(usage.prompt_tokens) - estimateNext;
      };
      /** @type {string[]} */
      const shownChunks = [];
      let shownLen = 0;
      const getShown = () => (shownChunks.length <= 1 ? (shownChunks[0] || "") : (shownChunks.splice(0, shownChunks.length, shownChunks.join("")), shownChunks[0]));
      let told = 0;
      let visibleLen = 0;
      let heldBack = "";
      let holding = false;
      let recentTail = "";
      let cutFound = false;
      try {
        const reply = await this.client.reply({ ...request, ...(side ? { sideRequest: true } : this.host.inspectChanges ? { visualTurn: true } : {}), onText: (/** @type {string} */ text) => {
          if (!text) return;
          shownChunks.push(text);
          shownLen += text.length;
          if (side) return;
          if (!request.assist) { this.emit({ type: "delta", chat: chat.id, text }); return; }
          // An Assist reply streams its tool requests as text: only the words before them are shown.
          // Fast-path O(1) streaming: scan only a rolling tail unless a fence (``), bare JSON opener, or pending candidate is active,
          // and stop scanning once a confirmed tool request cut is found.
          if (!cutFound) {
            const scan = recentTail + text;
            recentTail = scan.length > 160 ? scan.slice(-160) : scan;
            const maybeTrigger = scan.includes("``") || /(?:^|\n)[ \t]*\{/.test(scan);
            if (!maybeTrigger && !holding) {
              const combined = heldBack + text;
              const trail = /`{1,3}$/.exec(combined);
              const out = trail ? combined.slice(0, trail.index) : combined;
              heldBack = trail ? trail[0] : "";
              if (out) { visibleLen += out.length; this.emit({ type: "delta", chat: chat.id, text: out }); }
            } else {
              const full = getShown();
              const now = visibleText(full, true);
              if (now.length > visibleLen) {
                const diff = now.slice(visibleLen);
                visibleLen = now.length;
                this.emit({ type: "delta", chat: chat.id, text: diff });
              }
              heldBack = full.slice(visibleLen).match(/^`{1,3}$/)?.[0] || "";
              holding = visibleLen + heldBack.length < full.length;
              // Confirmed tool cut found (not merely a held-back ambiguous fence prefix): stop scanning visibleText.
              if (visibleText(full, false).length < full.trimEnd().length) cutFound = true;
            }
          }
          // The requests themselves aren't shown: the panel says which one is being written, and how far it's got.
          if (shownLen > visibleLen && Date.now() - told >= DRAFTING_EVERY_MS) {
            const calls = draftingRequests(getShown());
            if (calls.length) { told = Date.now(); this.emit({ type: "drafting", chat: chat.id, calls }); }
          }
        }, onCalls: (/** @type {{name: string, chars: number, path: string}[]} */ calls) => {
          // A tool call being written (a long file can take minutes): the panel says so, a few times a second at most.
          if (side || Date.now() - told < DRAFTING_EVERY_MS) return;
          told = Date.now();
          this.emit({ type: "drafting", chat: chat.id, calls });
        }, onRetry: ({ waitMs, status }) => {
          if (side) return;
          const why = status === 429 ? "rate-limit" : status === 503 ? "busy" : `HTTP ${status}`;
          this.emit({ type: "retrying", chat: chat.id, why, waitMs });
        } });
        reconcileUsage(reply.usage);
        return reply;
      } catch (error) {
        const e = /** @type {any} */ (error);
        reconcileUsage(e.usage);
        if (e.usage) this._spend(chat, e.usage, e.credits, !!request.assist, !!side); // an empty reply was still billed (an Assist one is free, as ever)
        const stopped = error instanceof Cancelled || request.signal.aborted;
        const partial = e.partial || getShown();
        if (partial && !side) {
          chat.messages.push(request.assist ? { role: "assistant", content: visibleText(partial), meta: { incomplete: true, lane: "assist", raw: partial } }
            : { role: "assistant", content: partial, meta: { incomplete: true } });
          throw stopped ? new Cancelled() : error;
        }
        if (stopped) throw new Cancelled();
        const last = request.messages[request.messages.length - 1];
        if (e.empty) {
          // Only after results (not after your own message): on the Assist lane those are inside a user message.
          const lastStored = chat.messages.at(-1);
          const afterResults = request.assist ? lastStored?.role === "tool"
            : last.role === "tool" || ((isVisualContinuation(chat.messages, chat.messages.length - 1)
              || (lastStored?.role === "tool" && !!lastStored?.meta?.afterBatchNote))
              && request.messages.at(-2)?.role === "tool" && last.role === "user");
          if (!e.transient || emptyTried || !afterResults) throw error;
          emptyTried = true;
          const note = request.assist ? assistText(TEXTS.emptyReply) : TEXTS.emptyReply;
          // A confirmed empty reply after results gets the usual one corrective note.
          // Keep image parts intact and never append text onto ask_user protocol JSON payloads.
          if (!request.assist && last.role === "tool" && lastStored?.role === "tool" && lastStored?.meta?.name === ASK_TOOL_NAME) {
            request = { ...request, messages: [...request.messages, { role: "user", content: note.trim() }] };
          } else {
            const content = Array.isArray(last.content)
              ? [{ ...last.content[0], text: last.content[0].text + note }, ...last.content.slice(1)]
              : last.content + note;
            request = { ...request, messages: [...request.messages.slice(0, -1), { ...last, content }] };
          }
          this.emit({ type: "retrying", chat: chat.id, why: "empty" });
          continue;
        }
        if (!e.transient || !e.uncertain || e.exhausted || uncertainTried || request.noUncertainRetry
          || (request.fastFail502 && request.assist && request.session && e.status === 502)) throw error;
        uncertainTried = true;
        this.emit({ type: "retrying", chat: chat.id, why: e.message });
        await sleep(this.retryDelays[0] ?? 0, request.signal);
      }
    }
  }

  /**
   * Pin the Tool-lane system prompt and tool-definition flags per compaction epoch while prompt caching is active so
   * mid-chat edits to AGENTS.md, skills, docs or rules never mutate message [0] and bust the KV cache. External
   * section changes are delivered once on the next user turn via `meta.systemUpdate`. Security-sensitive changes
   * (`readOnly` toggle) and newly added docs (`hasDocs` false → true) refresh immediately.
   * @param {Chat} chat @param {string} liveSystem @param {any} settings
   */
  _resolvePrefix(chat, liveSystem, settings) {
    const c = /** @type {any} */ (chat);
    const ec = epochCacheSettings(chat, settings);
    const preservePrefix = ec.cacheDiscount === "on";
    const liveReadOnly = !!settings.readOnly;
    const liveHasDocs = settings.hasDocs !== false;
    const liveHasGit = settings.hasGit !== false;
    const liveAllowDelegate = offersDelegation(chat, settings);
    const liveBrainMode = settings.brainMode || "off";
    const brainDefs = liveBrainMode !== "off" ? brainToolDefinitions(liveBrainMode === "read") : [];
    if (!preservePrefix) {
      const had = !!c.cachePrefix;
      if (had) delete c.cachePrefix;
      return { system: liveSystem, tools: [...toolDefinitions(liveReadOnly, liveHasDocs, liveHasGit, liveAllowDelegate), ...brainDefs], changed: had };
    }
    const epoch = chat.compaction ? chat.compaction.through : 0;
    const p = c.cachePrefix;
    if (!canReusePrefix(chat, p, liveReadOnly, liveHasDocs, liveAllowDelegate, liveHasGit, liveBrainMode)) {
      c.cachePrefix = { epoch, workerRules: WORKER_RULES, readOnly: liveReadOnly, hasDocs: liveHasDocs, hasGit: liveHasGit, allowDelegate: liveAllowDelegate, brainMode: liveBrainMode, system: liveSystem, liveHash: hashText(liveSystem), compactAt: ec.compactAt };
      return { system: liveSystem, tools: [...toolDefinitions(liveReadOnly, liveHasDocs, liveHasGit, liveAllowDelegate), ...brainDefs], changed: true };
    }
    let changed = false;
    const last = chat.messages[chat.messages.length - 1];
    if (last && last.role === "user" && !last.meta?.systemUpdate) {
      const liveHash = hashText(liveSystem);
      if (liveHash !== p.liveHash) {
        const delta = systemDelta(p.liveText ?? p.system, liveSystem);
        p.liveHash = liveHash;
        if (liveSystem === p.system) delete p.liveText;
        else p.liveText = liveSystem;
        if (delta) last.meta = { ...last.meta, systemUpdate: TEXTS.systemUpdated(delta) };
        changed = true;
      }
    }
    return { system: p.system, tools: [...toolDefinitions(p.readOnly, p.hasDocs, p.hasGit, liveAllowDelegate), ...brainDefs], changed };
  }

  /**
   * Detect unexpected drops in cached prompt tokens between consecutive Tool replies in the same epoch and model,
   * recording `chat.usage.cacheDrops` and emitting `cache-drop` with elapsed idle time for diagnostics.
   * When the outgoing `memory_*` tool list changed between replies, attribute it separately instead of flagging an
   * unexplained cache drop.
   * @param {Chat} chat @param {string} model @param {any} usage @param {boolean} workers @param {boolean} [tests] @param {boolean} [run] @param {number} [memoryTools] @param {boolean} [changes]
   */
  _watchCacheDrop(chat, model, usage, workers, tests = false, run = false, brainMode = "off", changes = true, ask = false) {
    const prompt = Number(usage?.prompt_tokens) || 0;
    if (!(prompt > 0)) return;
    const cached = cachedTokens(usage);
    const epoch = chat.compaction ? chat.compaction.through : 0;
    const nowMs = this.now().getTime();
    const u = /** @type {any} */ (chat.usage);
    const prev = u.lastReply;
    if (prev && prev.epoch === epoch && prev.model === model && prev.workers === workers && !!prev.tests === tests && !!prev.run === run
      && (prev.ask === undefined || !!prev.ask === ask)
      && (prev.changes === undefined || !!prev.changes === changes)
      && (prev.brainMode === undefined || prev.brainMode === brainMode)
      && prev.prompt >= CACHE_DROP_MIN_PROMPT && prev.cached >= CACHE_DROP_MIN_PREV_CACHED
      && prompt >= prev.prompt * 0.9 && cached < prev.cached * 0.6) {
      const idleMs = Math.max(0, nowMs - (prev.at || nowMs));
      u.cacheDrops = (u.cacheDrops || 0) + 1;
      this.emit({ type: "cache-drop", chat: chat.id, prompt, cached, prevPrompt: prev.prompt, prevCached: prev.cached, idleMs });
    }
    u.lastReply = { at: nowMs, epoch, model, prompt, cached, workers, tests, run, brainMode, changes, ask };
  }

  /**
   * Summarise the older part of the chat once it's past the limit. Whole recent turns are kept word for
   * word, up to about a fifth of the limit; the message at `limit` and after (your new one) always is.
   * If the summary request fails, the chat goes on as it is: compaction only saves tokens.
   * With `force` (/compact) it runs whatever the size, keeps nothing word for word, and can be told what to keep.
   * @param {Chat} chat @param {AbortSignal} signal @param {number} limit
   * @param {{force?: boolean, focus?: string, summariser?: string, system?: string, workerTokens?: number, imageUrl?: (image: any) => string | null, reuse?: {messages?: any[], system?: string, cacheDiscount?: string | null}}} [options]
   * @returns {Promise<"done" | "skipped" | "nothing" | "failed">}
   */
  async _compactIfDue(chat, signal, limit, options = {}) {
    const force = !!options.force;
    const settings = this.settings();
    const assistLane = laneOf(modelOf(chat, settings), settings) === "assist";
    if (assistLane && !force) return "skipped";
    const ratio = chat.tokenRatio || 1;
    const ec = epochCacheSettings(chat, settings);
    const compactAt = ec.compactAt;
    const cacheOpts = { cacheDiscount: ec.cacheDiscount };
    const preservePrefix = ec.cacheDiscount === "on";
    const effectivePre = !assistLane ? pinnedPrefixOf(chat, "", settings) : null;
    const liveSystem = options.system !== undefined ? options.system
      : (!assistLane && !effectivePre?.pinned ? await this.host.systemPrompt(chat, { signal }) : "");
    const effective = !assistLane ? (effectivePre?.pinned ? effectivePre : pinnedPrefixOf(chat, liveSystem, settings)) : null;
    let tokens = 0; // the chat as it would go, in tokens as estimated (automatic checks only)
    if (!force) {
      trim(chat, compactAt, cacheOpts);
      const sys = effective ? effective.system : liveSystem;
      const built = outbound(chat, sys, options.imageUrl, options.reuse ? { ...cacheOpts, lockFold: true } : cacheOpts);
      const size = estimateMessages(built) + (options.workerTokens || 0)
        + estimate(JSON.stringify(effective ? effective.tools : toolDefinitions(!!settings.readOnly, settings.hasDocs !== false, settings.hasGit !== false, offersDelegation(chat, settings))));
      tokens = size * ratio;
      if (tokens < compactAt) {
        if (options.reuse) {
          options.reuse.messages = built;
          options.reuse.system = sys;
          options.reuse.cacheDiscount = cacheOpts.cacheDiscount;
        }
        return "skipped";
      }
    }
    const start = chat.compaction ? chat.compaction.through : 0;
    const keep = force ? 0 : compactAt / 5 / ratio; // in estimated tokens
    let cut = limit;
    let kept = 0;
    for (let index = limit - 1; index > start; index--) {
      const message = chat.messages[index];
      kept += sizeOf(message, !preservePrefix, options.imageUrl);
      if (kept > keep) break;
      if (message.role === "user" && !message.meta?.resume) cut = index;
    }
    if (cut <= start) return force ? "nothing" : "skipped";
    // Summarising a sliver (a warm-up turn before a huge one) costs a request and saves nothing.
    const summarisable = chat.messages.slice(start, cut).reduce((sum, m) => sum + sizeOf(m, !preservePrefix, options.imageUrl), 0) * ratio;
    if (!force && summarisable < compactAt * MIN_COMPACT_SHARE) return "skipped";
    // A summary that failed isn't asked for again before every step of the same task, nor billed again before every
    // new message: on that model, a new message waits until the chat has grown by a tenth of the limit since, or is a
    // fifth past the limit; the same summary, in the same task, until the chat has grown by a fifth of the limit since.
    // /compact always tries, and a summary that works clears the hold.
    const model = modelOf(chat, settings);
    const attempt = `${start}:${cut}:${limit}:${model}`;
    const hold = this.compactHolds.get(chat.id);
    const held = hold?.model === model ? hold : undefined;
    if (!force && held && tokens < (held.attempt === attempt ? held.tokens + compactAt * COMPACT_RETRY_OVER
      : Math.min(held.tokens + compactAt * COMPACT_RETRY_GROWTH, compactAt * (1 + COMPACT_RETRY_OVER)))) return "skipped";
    const holdBack = () => { if (!force) this.compactHolds.set(chat.id, { attempt, model, tokens }); };
    const focus = String(options.focus || "").trim().slice(0, MAX_FOCUS_CHARS);
    this.emit({ type: "compacting", chat: chat.id });
    let reply;
    let freeSide = assistLane; // what wrote it was an Assist model (free)
    let whole = false; // it was asked for whole (stream: false), not streamed
    let spent = false;
    try {
      const rawBudget = Math.floor(compactAt * CHARS_PER_TOKEN * 0.8);
      const toolBudget = Math.min(rawBudget, 320_000);
      const assistBudget = Math.min(rawBudget, 160_000);
      const askFor = (/** @type {number} */ budget) => {
        const transcript = transcriptOf(chat, start, cut, budget);
        return `${TEXTS.compactionTranscript}\n\n${transcript}\n\n${TEXTS.compaction}` + (focus ? `\n\n${TEXTS.compactionFocus(focus)}` : "");
      };
      // An Assist model takes no system message, and a side request there goes whole (not streamed), without a session.
      // A Tool model's chat is summarised by its Assist twin when it has one (free of the allowance, and still there
      // once it's used up); if the twin fails (or there is none), warm-prefix compaction reuses the cached Tool prefix
      // when prompt caching is active, falling back to a cold transcript summary if needed.
      const preferred = !assistLane && options.summariser && laneOf(options.summariser, settings) === "assist"
        && (!settings.modelAllowed || settings.modelAllowed(options.summariser)) ? String(options.summariser) : "";
      const freeModels = assistLane ? [] : [...new Set([preferred, twinOf(modelOf(chat, settings), settings)].filter(Boolean))];
      const assistAsk = assistLane || freeModels.length ? askFor(assistBudget) : "";
      // Avoid spending the last of this worker's guard on a summary it
      // cannot use. Allow for the kept tail, a fresh prefix and a short recap.
      const reserve = settings.isSubagent && effective ? Math.ceil(ratio * (
        estimate(effective.system) + estimate(JSON.stringify(effective.tools)) + 2048
        + chat.messages.slice(cut).reduce((sum, m) => sum + sizeOf(m, !preservePrefix, options.imageUrl), 0))) : 0;
      const own = () => assistLane
        ? this._patient(chat, { model: modelOf(chat, settings), signal, assist: true, stream: false, messages: [{ role: "user", content: assistAsk }] }, true)
        : this._patient(chat, { model: modelOf(chat, settings), signal, effort: "low", messages: [
          { role: "system", content: TEXTS.compactionSystem }, { role: "user", content: toolBudget === assistBudget && assistAsk ? assistAsk : askFor(toolBudget) }] }, true, reserve);
      for (const candidate of freeModels) {
        let answer;
        try {
          answer = await this._patient(chat, { model: candidate, signal, assist: true, stream: false, noUncertainRetry: true, messages: [{ role: "user", content: assistAsk }] }, true);
        } catch (error) {
          if (error instanceof Cancelled || signal.aborted) throw error;
          continue;
        }
        // A summary that didn't end normally is passed over, counted once (free), and the next writer tried.
        if (signal.aborted || !summaryProblem(answer, true)) { reply = answer; freeSide = true; whole = true; break; }
        this._spend(chat, answer.usage, answer.credits, true, true);
      }
      if (!reply && !assistLane && preservePrefix && effective) {
        const prefixChat = /** @type {Chat} */ ({ ...chat, messages: chat.messages.slice(0, cut) });
        const warmMessages = outbound(prefixChat, effective.system, (image) => this.host.imageUrl ? this.host.imageUrl(image) : null, cacheOpts);
        const tail = warmMessages[warmMessages.length - 1];
        if (warmMessages.length > 1 && tail?.role === "assistant" && !tail.tool_calls?.length) {
          const warmAsk = `${TEXTS.compaction}\n\n${TEXTS.compactionNoTools}` + (focus ? `\n\n${TEXTS.compactionFocus(focus)}` : "");
          warmMessages.push({ role: "user", content: warmAsk });
          try {
            const warmReply = await this._patient(chat, {
              model: modelOf(chat, settings), signal, effort: "low",
              tools: effective.tools,
              messages: warmMessages, noUncertainRetry: true,
            }, true, reserve);
            this._spend(chat, warmReply.usage, warmReply.credits, false, true);
            if (signal.aborted || !summaryProblem(warmReply)) {
              reply = warmReply;
              freeSide = false;
              spent = true;
            }
          } catch (error) {
            if (error instanceof Cancelled || signal.aborted) throw error;
            reply = null;
          }
        }
      }
      if (!reply) {
        if (signal.aborted) throw new Cancelled();
        freeSide = assistLane;
        whole = assistLane; // an Assist chat's own summary goes whole; a Tool model's streams
        reply = await own();
      }
    } catch (error) {
      if (error instanceof Cancelled || signal.aborted) throw new Cancelled();
      this.emit({ type: "compaction-failed", chat: chat.id, message: error instanceof Error ? error.message : String(error) });
      holdBack();
      return "failed";
    }
    if (!spent) this._spend(chat, reply.usage, reply.credits, freeSide, true); // free when an Assist model wrote it
    // Checked before anything changes: a summary cut off, filtered, asking for a tool, or arriving after Stop would
    // stand in for the turns it covers for the rest of the chat. The previous recap and the turns stay as they are.
    if (signal.aborted) throw new Cancelled();
    const problem = summaryProblem(reply, whole);
    if (problem) {
      this.emit({ type: "compaction-failed", chat: chat.id, message: problem });
      holdBack();
      return "failed";
    }
    chat.compaction = { through: cut, summary: reply.content.trim() };
    this.compactHolds.delete(chat.id);
    pruneCompacted(chat);
    // New compaction epoch: release pinned prefix so the next Tool request snapshots fresh workspace instructions/rules.
    delete /** @type {any} */ (chat).cachePrefix;
    // Refresh displayed context estimate so the footer immediately reflects the condensed history.
    if (chat.usage) {
      const afterTokens = estimate(chat.compaction.summary) + chat.messages.slice(cut).reduce((sum, m) => sum + sizeOf(m, false, options.imageUrl), 0);
      if (chat.usage.context) chat.usage.context = afterTokens;
      if (chat.usage.assistContext) chat.usage.assistContext = 0;
    }
    // The session no longer matches the chat: the next Assist message starts afresh, with the recap carried over.
    if (chat.assist) chat.assist = { lost: true, why: "compacted", since: Date.now() };
    await this._save(chat);
    this.emit({ type: "compacted", chat: chat.id, through: cut });
    return "done";
  }

  /**
   * Name the chat from what's been said, after its first and third answers: one request of its own,
   * holding only an excerpt (no history, no tools; the model is stateless, so nothing else is needed).
   * Not awaited, silent if it fails, and never once you've renamed the chat yourself.
   * @param {Chat} chat
   */
  _title(chat) {
    if (this.settings().isSubagent) return;
    const answers = chat.messages.filter((m) => m.role === "assistant" && !m.tool_calls?.length && !m.meta?.incomplete
      && m.content.trim()).length;
    if (chat.titleSource === "user" || !TITLE_AFTER.includes(answers) || (chat.titledAt ?? 0) >= answers) return;
    const excerpt = titleExcerpt(chat.messages);
    if (!excerpt) return;
    chat.titledAt = answers;
    const settings = this.settings();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
    const assistLane = laneOf(modelOf(chat, settings), settings) === "assist";
    // Named by the Tool model's Assist twin when it has one (free of the allowance); by the chat's model otherwise,
    // or if the twin fails, unless the chat was deleted meanwhile.
    const twin = assistLane ? "" : twinOf(modelOf(chat, settings), settings);
    const ask = (/** @type {string} */ model, /** @type {boolean} */ assist) => this.client.reply({ model, signal: controller.signal,
      ...(assist ? { assist: true, stream: false } : { effort: "low" }), messages: [{ role: "user", content: TEXTS.titleRequest(excerpt) }] })
      .then((/** @type {any} */ reply) => ({ reply, free: assist }));
    const own = () => this.host.isRemoved?.(chat.id) ? Promise.reject(new Cancelled()) : ask(modelOf(chat, settings), assistLane);
    Promise.resolve().then(() => twin
      ? ask(twin, true).then((done) => cleanTitle(done.reply.content || "") ? done : own(),
        () => controller.signal.aborted ? Promise.reject(new Cancelled()) : own())
      : ask(modelOf(chat, settings), assistLane))
      .then(async (/** @type {any} */ { reply, free }) => {
        // A personal turn may have replaced the chat while naming was in
        // flight. Apply both updates to its current owner in one checkpoint.
        const apply = async (/** @type {Chat} */ target, current = () => true) => {
          if (reply.usage) this._spend(target, reply.usage, reply.credits, free, true);
          const title = cleanTitle(reply.content || "");
          const rename = title && target.titleSource !== "user" && title !== target.title;
          if (rename) { target.title = title; target.titleSource = "auto"; }
          if (reply.usage || rename) await this._save(target);
          // Under the store lock a deletion or a user's rename can win.
          if (rename && current() && target.titleSource === "auto" && target.title === title)
            this.emit({ type: "titled", chat: target.id, title });
        };
        return this.host.updateTitle ? this.host.updateTitle(chat.id, apply) : apply(chat);
      })
      .catch(() => {}) // a name isn't worth an error
      .finally(() => clearTimeout(timer));
  }

  /** Answer every call still owed one (a reply that stopped mid-batch). @param {Chat} chat @param {string} why */
  _settle(chat, why) {
    const answered = new Set();
    for (let index = chat.messages.length - 1; index >= 0; index--) {
      const message = chat.messages[index];
      if (message.role === "tool") { answered.add(message.tool_call_id); continue; }
      if (message.role !== "assistant") continue;
      const calls = message.tool_calls || [];
      const askParsed = calls.map((/** @type {any} */ c) => c.function.name === ASK_TOOL_NAME ? parseArguments(ASK_TOOL_NAME, c.function.arguments, false) : null);
      const askTotal = askParsed.filter(Boolean).length;
      const validAskBatch = askTotal >= 1 && askTotal <= MAX_CARDS && askParsed.every((/** @type {any} */ p) => !p || !p.problem);
      const askDisp = message.meta?.askDisposition;
      const canSettleAsk = askDisp
        ? askDisp === "eligible"
        : (validAskBatch && message.meta?.finish !== "length" && !message.meta?.incomplete && message.meta?.lane !== "assist");
      let askIndex = 0;
      for (let at = 0; at < calls.length; at++) {
        const call = calls[at];
        const isAsk = call.function.name === ASK_TOOL_NAME;
        if (isAsk) askIndex++;
        if (answered.has(call.id)) continue;
        if (askTotal > 0 && why !== TEXTS.notRunLimit && askDisp !== "limit") {
          if (isAsk) {
            if (canSettleAsk && validAskBatch && askParsed[at]?.args) {
              const norm = askParsed[at].args;
              const record = buildRecord(norm, askIndex, askTotal, { status: "cancelled" });
              chat.messages.push({ role: "tool", tool_call_id: call.id, content: ASK.cancelled, meta: { name: ASK_TOOL_NAME,
                label: labelOf(ASK_TOOL_NAME, norm), summary: formatSummary(record), failed: true, ask: record } });
            } else {
              const unavailable = askDisp === "unavailable" || message.meta?.lane === "assist";
              chat.messages.push({ role: "tool", tool_call_id: call.id, content: unavailable ? ASK.unavailable : ASK.invalid,
                meta: { name: ASK_TOOL_NAME, label: "Question", summary: unavailable ? "Question unavailable" : "Invalid question", failed: true } });
            }
          } else {
            const args = parseArguments(call.function.name, call.function.arguments, false).args;
            chat.messages.push({ role: "tool", tool_call_id: call.id, content: ASK.pendingSibling, meta: { name: call.function.name,
              label: labelOf(call.function.name, args), summary: "Not run: " + labelOf(call.function.name, args), failed: true } });
          }
          continue;
        }
        const args = parseArguments(call.function.name, call.function.arguments, false).args;
        chat.messages.push({ role: "tool", tool_call_id: call.id, content: askDisp === "limit" ? TEXTS.notRunLimit : why, meta: { name: call.function.name,
          label: labelOf(call.function.name, args), summary: "Not run: " + labelOf(call.function.name, args), failed: true } });
      }
      break; // only the latest reply can be owed answers
    }
  }

  async _save(/** @type {Chat} */ chat) {
    chat.updated = Date.now();
    await this.host.save(chat);
  }
}

const STOPPED = Symbol("stopped");

/** A promise's value, or STOPPED as soon as the signal fires (the work goes on, its result unused). @param {Promise<any>} work @param {AbortSignal} signal */
function untilStopped(work, signal) {
  work.catch(() => {}); // if it's left behind, its failure is nobody's
  /** @type {() => void} */
  let onAbort = () => {};
  const stopped = new Promise((resolve) => {
    onAbort = () => resolve(STOPPED);
    if (signal.aborted) resolve(STOPPED);
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  // The work first: a result that's already there wins over a stop that came at the same moment. However it ends, the
  // listener goes (a batch of reads left one each on the signal).
  return Promise.race([work, stopped]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** Only our in-batch image continuation, never an ordinary Resume or new turn.
 * @param {Stored[]} messages @param {number} index */
function isVisualContinuation(messages, index) {
  const m = messages[index];
  return m?.role === "user" && m.meta?.auto && m.meta?.resume && m.meta?.visualFrame?.visual === true
    && messages[index - 1]?.role === "tool";
}

/**
 * Whether the tool-calling loop containing `sliced[offset]` was closed by a plain assistant text reply before the
 * next user message. An interrupted turn (Stop, declined approval, step limit, error) followed by a new user message
 * or Resume is NOT closed, so Tool thought_signatures must stay intact and Assist calls must fold to text.
 * @param {Stored[]} sliced @param {number} offset
 */
function isClosedCallTurn(sliced, offset) {
  for (let j = offset + 1; j < sliced.length; j++) {
    const m = sliced[j];
    if (isVisualContinuation(sliced, j)) continue;
    if (m.role === "user") return false;
    if (m.role === "assistant") {
      // A partial stream or length cutoff closes none of this turn's calls,
      // including reads after the last inspection and calls in text-only turns.
      if (m.meta?.incomplete) return false;
      const hasCalls = m.tool_calls?.some((/** @type {any} */ c) => c.function?.name !== "plan");
      if (!hasCalls && String(m.content || "").trim()) return true;
    }
  }
  return false;
}

/** The chat as the model gets it: the system message, the recap (if compacted), then what's after it. */
/**
 * The request's messages, from the chat. A message with images goes as parts: its text, then each image (at low
 * detail once its task is over: it's sent again with every step, and costs a quarter as much that way). One that's
 * gone is a line in the text instead. `imageUrl` gives each image's data; the default stands in for them (a size estimate).
 * @param {Chat} chat @param {string} system @param {(image: any) => string | null} [imageUrl]
 * @param {{cacheDiscount?: string | null, lockFold?: boolean, prior?: Map<number,string>}} [options]
 */
function outbound(chat, system, imageUrl = image => image?.visual ? null : "", options = {}) {
  const preservePrefix = options?.cacheDiscount === "on";
  /** @type {any[]} */
  const out = [{ role: "system", content: system }];
  let start = 0;
  if (chat.compaction) {
    out.push({ role: "user", content: TEXTS.compaction }, { role: "assistant", content: chat.compaction.summary });
    start = chat.compaction.through;
  }
  // The task being worked on, a Resume's "carry on" included: its own calls are sent as they came.
  const current = taskStart(chat);
  const sliced = chat.messages.slice(start);
  const answered = new Set(sliced.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
  /** @type {Map<string, string>} unclosed Assist calls folded to text (no thought_signature, avoids HTTP 400 on strict endpoints) */
  const foldedAssist = new Map();
  const pushUser = (/** @type {any} */ content) => {
    const prev = out[out.length - 1];
    if (!prev || prev.role !== "user") { out.push({ role: "user", content }); return; }
    if (typeof prev.content === "string" && typeof content === "string") {
      prev.content += "\n\n" + content;
    } else if (Array.isArray(prev.content) && typeof content === "string") {
      prev.content = [...prev.content, { type: "text", text: "\n\n" + content }];
    } else if (typeof prev.content === "string" && Array.isArray(content)) {
      prev.content = [{ type: "text", text: prev.content + "\n\n" }, ...content];
    } else if (Array.isArray(prev.content) && Array.isArray(content)) {
      prev.content = [...prev.content, ...content];
    } else {
      out.push({ role: "user", content });
    }
  };
  // Resolve each image once in message order, then cap total encoded bytes under the gateway's 8 MiB limit (keeping newest whole).
  const MAX_OUTBOUND_IMAGE_BYTES = 6.5 * 1024 * 1024;
  /** @type {Map<any, string | null>} */
  const resolvedImages = new Map();
  for (const message of sliced) {
    for (const img of imagesOf(message)) {
      if (!resolvedImages.has(img)) resolvedImages.set(img, imageUrl(img));
    }
  }
  let imageBytes = 0;
  for (let i = sliced.length - 1; i >= 0; i--) {
    const imgs = imagesOf(sliced[i]);
    for (let j = imgs.length - 1; j >= 0; j--) {
      const url = resolvedImages.get(imgs[j]) ?? null;
      if (url === null) continue;
      if (imageBytes + url.length > MAX_OUTBOUND_IMAGE_BYTES && imageBytes > 0) resolvedImages.set(imgs[j], null);
      else imageBytes += url.length;
    }
  }
  const boundedImageUrl = resolvedImages.size ? (/** @type {any} */ img) => (resolvedImages.has(img) ? /** @type {string | null} */ (resolvedImages.get(img)) : imageUrl(img)) : imageUrl;
  for (const [offset, message] of sliced.entries()) {
    const earlier = start + offset < current;
    const shrinkEarlier = earlier && !preservePrefix;
    if (message.role === "user") {
      const content = withImages(message, shrinkEarlier, boundedImageUrl);
      const view = preservePrefix && options.prior?.get(start + offset);
      const extra = view ? "\n\n" + view : "";
      pushUser(!extra ? content : Array.isArray(content) ? [...content, { type: "text", text: extra }] : content + extra);
    } else if (message.role === "assistant") {
      if (!message.content && !message.tool_calls?.length) continue;
      // Earlier write_file/edit_file calls stay whole (stripping arguments made models copy empty calls).
      // Plan calls from before plans were taken out (0.2.14) and orphaned calls without a tool result: left out.
      const kept = message.tool_calls?.filter((/** @type {any} */ c) => c.function.name !== "plan" && answered.has(c.id));
      if (!message.content && !kept?.length) continue;
      const closed = kept?.length ? isClosedCallTurn(sliced, offset) : true;
      // Unclosed Assist calls (mid-turn or interrupted earlier turn) have no thought_signature; folding them to text
      // avoids HTTP 400 on strict Tool endpoints without emitting provider-specific sentinel fields. Once sent folded
      // on the Tool lane (`meta.folded`), keep them folded so a later Tool closing reply never retroactively unfolds them.
      if (message.meta?.lane === "assist" && kept?.length && !kept.some((/** @type {any} */ c) => c.extra_content)
        && (message.meta?.folded || !closed)) {
        if (options?.lockFold && !message.meta?.folded) message.meta = { ...message.meta, folded: true };
        for (const call of kept) foldedAssist.set(call.id, labelOf(call.function.name, argumentsOf(call)));
        const text = message.meta?.raw || [message.content, ...kept.map(requestBlock)].filter(Boolean).join("\n\n");
        out.push({ role: "assistant", content: text });
        continue;
      }
      let calls = kept;
      // On uncached gateways, completed earlier turns strip thought_signatures to avoid re-billing them every step.
      // When prompt caching is active, preserve them so turn transitions never mutate earlier messages in the KV prefix.
      if (shrinkEarlier && closed && calls?.some((/** @type {any} */ c) => c.extra_content !== undefined)) {
        calls = calls.map((/** @type {any} */ c) => {
          if (c.extra_content === undefined) return c;
          const { extra_content: _sig, ...rest } = c;
          return rest;
        });
      }
      out.push({ role: "assistant", content: message.content, ...(calls?.length ? { tool_calls: calls } : {}) });
    } else if (message.role === "tool") {
      const text = resultText(message, shrinkEarlier);
      if (foldedAssist.has(message.tool_call_id)) {
        pushUser(`Result of ${foldedAssist.get(message.tool_call_id)}:\n${text}`);
      } else {
        out.push({ role: "tool", tool_call_id: message.tool_call_id, content: text });
      }
      if (typeof message.meta?.afterBatchNote === "string" && message.meta.afterBatchNote) {
        pushUser(message.meta.afterBatchNote);
      }
    }
  }
  // A recap's kept part may start with results whose calls were summarised away: drop those.
  const offered = new Set(out.flatMap((m) => (m.tool_calls || []).map((/** @type {any} */ c) => c.id)));
  return out.filter((m) => m.role !== "tool" || offered.has(m.tool_call_id));
}

/**
 * A user message's text as sent on the Tool lane: its content plus any pinned-prefix update note delivered on this turn.
 * @param {Stored} message
 */
function userText(message) {
  const update = typeof message?.meta?.systemUpdate === "string" ? message.meta.systemUpdate : "";
  return update ? `${message.content}\n\n${update}` : message.content;
}

/**
 * A user message's content as it's sent: its text alone, or its text and its images as parts.
 * @param {Stored} message @param {boolean} earlier its task is over (low detail) @param {(image: any) => string | null} imageUrl
 */
function withImages(message, earlier, imageUrl) {
  const text = userText(message);
  const images = imagesOf(message);
  if (!images.length) return text;
  /** @type {any[]} */
  const parts = [{ type: "text", text }];
  for (const image of images) {
    const url = imageUrl(image);
    if (url === null) parts[0].text += missingImage(image);
    else parts.push({ type: "image_url", image_url: earlier ? { url, detail: "low" } : { url } });
  }
  return parts.length > 1 ? parts : parts[0].text;
}

/** The images a stored message has (pasted or attached with it). @param {Stored} message @returns {any[]} */
function imagesOf(message) {
  // A label only. The owning turn alone can resolve this exact object to an in-memory URL.
  if (message.role === "user" && message.meta?.visualFrame?.visual === true) return [message.meta.visualFrame];
  return message.role === "user" && Array.isArray(message.meta?.images) ? message.meta.images : [];
}

/** @param {any} image */
function missingImage(image) { return "\n\n" + TEXTS.imageGone(String(image.name || "image")); }

/** Only an owning run can resolve its Preview markers. Expired labels cost the
 * text of the missing-image notice. Ordinary attachment estimates stay unchanged.
 * @param {Stored} message @param {(image: any) => string | null} [imageUrl] */
function imageEstimate(message, imageUrl) {
  const marker = message.meta?.visualFrame;
  if (message.role === "user" && marker?.visual === true && !imageUrl?.(marker))
    return { count: 0, notice: missingImage(marker) };
  return { count: imagesOf(message).length, notice: "" };
}

/** A message's content in estimated tokens: its text, and what each image part costs. @param {any} content */
function contentTokens(content) {
  if (!Array.isArray(content)) return estimate(content);
  return content.reduce((sum, part) => sum + (part?.type === "text" ? estimate(part.text)
    : part?.type === "image_url" ? (part.image_url?.detail === "low" ? IMAGE_TOKENS_LOW : IMAGE_TOKENS) : 0), 0);
}

// ---------------------------------------------------------------- where the tokens go (Copy diagnostics) --

/** What a request is made of. Numbers only ever leave this: no text, no paths. */
const KINDS = /** @type {const} */ ({
  results: "tool results", system: "the system prompt", tools: "the tool definitions", user: "your messages", text: "the model's own text",
  calls: "its tool calls' arguments", signatures: "thought signatures", standIns: "stand-ins for cut results",
  kept: "kept instructions, skills and notes", recap: "the summary of earlier turns", images: "images",
});

/**
 * The request as outbound() builds it, by kind, in characters.
 * @param {Chat} chat @param {string} system @param {any[]} tools @param {{cacheDiscount?: string | null, imageUrl?: (image: any) => string | null}} [options]
 * @returns {Record<keyof typeof KINDS, number>}
 */
function breakdown(chat, system, tools, options = {}) {
  const preservePrefix = options?.cacheDiscount === "on";
  const parts = /** @type {Record<keyof typeof KINDS, number>} */ (Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, 0])));
  parts.system = system.length;
  parts.tools = JSON.stringify(tools).length;
  let start = 0;
  if (chat.compaction) {
    parts.recap = TEXTS.compaction.length + chat.compaction.summary.length;
    start = chat.compaction.through;
  }
  const current = taskStart(chat); // as outbound sends it
  const sliced = chat.messages.slice(start);
  const offered = new Set();
  for (const [offset, message] of sliced.entries()) {
    const shrinkEarlier = start + offset < current && !preservePrefix;
    if (message.role === "user") {
      const images = imageEstimate(message, options.imageUrl);
      parts.user += message.content.length + images.notice.length;
      if (typeof message.meta?.systemUpdate === "string" && message.meta.systemUpdate) {
        parts.kept += message.meta.systemUpdate.length + 2;
      }
      // In characters as the rest is (what an image costs in tokens, as that many characters would).
      parts.images += images.count * (shrinkEarlier ? IMAGE_TOKENS_LOW : IMAGE_TOKENS) * CHARS_PER_TOKEN;
    } else if (message.role === "assistant") {
      const closed = message.tool_calls?.length ? isClosedCallTurn(sliced, offset) : true;
      parts.text += message.content.length;
      for (const call of message.tool_calls || []) {
        let sent = call;
        if (shrinkEarlier && closed && sent.extra_content !== undefined) {
          const { extra_content: _sig, ...rest } = sent;
          sent = rest;
        }
        const signature = sent.extra_content === undefined ? 0 : JSON.stringify(sent.extra_content).length;
        offered.add(call.id);
        parts.signatures += signature;
        parts.calls += JSON.stringify(sent).length - signature;
      }
    } else if (message.role === "tool" && offered.has(message.tool_call_id)) {
      const sent = resultText(message, shrinkEarlier).length;
      const keep = Math.min(sent, String(message.meta?.keep ?? "").length);
      parts[message.meta?.stub ? "standIns" : "results"] += sent - keep;
      parts.kept += keep;
    }
  }
  return parts;
}

/** A request's prompt tokens, shared out by what it was made of, added to the chat's running totals. */
function attribute(/** @type {Chat} */ chat, /** @type {Record<string, number>} */ made, /** @type {number} */ promptTokens) {
  const total = Object.values(made).reduce((sum, chars) => sum + chars, 0);
  if (!total || !(promptTokens > 0)) return;
  const u = /** @type {any} */ (chat.usage);
  u.by = u.by || {};
  for (const [kind, chars] of Object.entries(made)) u.by[kind] = (u.by[kind] || 0) + promptTokens * chars / total;
}

/**
 * read_file calls for lines the model had already read in the same task, with no change to the file in between:
 * `again` while the first result was still whole in the chat (avoidable), `afterCut` once it had been left out
 * (fair: the stand-in says to). By the paths as the model wrote them, so the same file spelled two ways isn't caught.
 * @param {Chat} chat @returns {{reads: number, again: number, againTokens: number, afterCut: number}}
 */
function repeatReads(chat) {
  /** @type {Map<string, {name: string, args: any}>} */
  const calls = new Map();
  /** @type {Map<string, {from: number, to: number, message: Stored}[]>} */
  let seen = new Map();
  const out = { reads: 0, again: 0, againTokens: 0, afterCut: 0 };
  const ratio = chat.tokenRatio || 1;
  for (const message of chat.messages) {
    if (message.role === "user" && !message.meta?.resume) seen = new Map(); // a new task
    for (const call of message.tool_calls || []) calls.set(call.id, { name: call.function?.name, args: argumentsOf(call) });
    if (message.role !== "tool" || message.meta?.failed) continue;
    const call = calls.get(String(message.tool_call_id));
    if (!call) continue;
    if (call.name === "read_file") {
      const key = pathKey(call.args.path);
      if (!key) continue;
      out.reads++;
      // The lines that came back, as the summary says; none (past the end, a skill): nothing to repeat or be repeated.
      const lines = linesRead(message);
      if (!lines) continue;
      const { from, to } = lines;
      const before = seen.get(key) || [];
      // A covering read still whole in the chat makes this one avoidable, whatever older ones were cut.
      const covers = (/** @type {{from: number, to: number}} */ read) => read.from <= from && read.to >= to;
      const wasWhole = (/** @type {{message: Stored}} */ read) => !read.message.meta?.stub || !!read.message.meta?.superseded;
      const first = before.find((read) => covers(read) && wasWhole(read)) ?? before.find(covers);
      if (first && !wasWhole(first)) out.afterCut++;
      else if (first) { out.again++; out.againTokens += Math.round(estimate(message.content) * ratio); }
      seen.set(key, [...before, { from, to, message }]);
    } else if (call.name === "edit_file" || call.name === "write_file" || call.name === "remove_item") seen.delete(pathKey(call.args.path));
    else if (call.name === "move_item") { seen.delete(pathKey(call.args.from)); seen.delete(pathKey(call.args.to)); }
  }
  return out;
}

/**
 * Where a chat's tokens went, as lines for Copy diagnostics: the billed totals, the prompt tokens by what they
 * carried (recorded request by request, so re-sending shows), the next request as it stands, and repeat reads.
 * @param {Chat} chat @param {string} system @param {any[]} tools @param {{cacheDiscount?: string | null, discountShare?: number | null, imageUrl?: (image: any) => string | null}} [options] @returns {string[]}
 */
function tokenReport(chat, system, tools, options = {}) {
  const n = (/** @type {number} */ x) => Math.round(x || 0).toLocaleString("en-US");
  const u = /** @type {any} */ (chat.usage);
  const table = (/** @type {Record<string, number>} */ amounts) => {
    const total = Object.values(amounts).reduce((sum, x) => sum + x, 0);
    return Object.entries(amounts).filter(([, amount]) => Math.round(amount) > 0).sort((a, b) => b[1] - a[1])
      .map(([kind, amount]) => `  ${(/** @type {any} */ (KINDS)[kind] ?? kind).padEnd(36)} ${n(amount).padStart(11)}  ${String(Math.round(amount / total * 100)).padStart(3)}%`);
  };
  const lines = [];
  if (u.subagentTokens) lines.push("Delegated Tool requests (included in total): " + n(u.subagentTokens) + " tokens.");
  if (u.workerRequests) {
    lines.push(`Recorded Tool worker runs: ${n(u.workerRuns)} (${n(u.workerResumes)} resumed) · ${n(u.workerRequests)} requests · ` +
      `${n(u.workerPrompt)} input tokens (${n(u.workerCached)} cached, ${Math.round(u.workerCached / Math.max(1, u.workerPrompt) * 100)}%).`);
  }
  if (u.requests) {
    const counted = (u.subagentTokens || 0) + (u.prompt || 0) + (u.output || 0) + (u.thinkingExtra || 0) + (u.side || 0);
    const share = options.cacheDiscount === "on" && Number.isFinite(options.discountShare) && /** @type {number} */ (options.discountShare) > 0
      ? /** @type {number} */ (options.discountShare) : 0;
    const saved = share && u.cached ? Math.round(u.cached * share) : 0;
    lines.push(`Where this chat's tokens went: ${n(u.requests)} request${u.requests === 1 ? "" : "s"} · ${n(u.prompt)} in` +
      (u.cached ? ` (${n(u.cached)} cached, ${Math.round(u.cached / Math.max(1, u.prompt) * 100)}%)` : "") + ` · ${n(u.output)} out` +
      (u.thinking ? ` (${n(u.thinking)} ${u.thinkingExtra ? "thinking" : "of it thinking"})` : "") + (u.side ? ` · ${n(u.side)} on summaries and titles` : "") +
      (saved ? ` · ~${n(saved)} saved by cache (~${Math.round(share * 100)}% discount)` : "") +
      (u.cacheDrops ? ` · ${u.cacheDrops} cache drop${u.cacheDrops === 1 ? "" : "s"}` : "") +
      (chat.usage.tokens - counted > 100 ? ` · ${n(chat.usage.tokens - counted)} from before this was recorded` : ""));
    if (u.by) lines.push("What the tokens in carried, over every request:", ...table(u.by));
  } else if (chat.usage.tokens && !u.subagentTokens) lines.push(`Where this chat's tokens went: not recorded (its ${n(chat.usage.tokens)} tokens were used before Solder kept count by kind).`);
  if (u.assistTokens) lines.push(`Assist models (not billed): ${n(u.assistTokens)} tokens, not broken down.`);
  const ratio = chat.tokenRatio || 1;
  const next = Object.fromEntries(Object.entries(breakdown(chat, system, tools, options)).map(([kind, chars]) => [kind, chars / CHARS_PER_TOKEN * ratio]));
  lines.push(`The next request as it stands, about ${n(Object.values(next).reduce((sum, x) => sum + x, 0))} tokens:`, ...table(next));
  const results = chat.messages.slice(chat.compaction ? chat.compaction.through : 0).filter((m) => m.role === "tool");
  const cut = results.filter((m) => m.meta?.stub).length;
  const reads = repeatReads(chat);
  lines.push(`Results in the chat: ${results.length - cut} whole, ${cut} cut to stand-ins${chat.compaction ? " (earlier turns are summarised)" : ""}.`,
    `Reads: ${reads.reads}` + (reads.again ? ` · ${reads.again} of lines already read in the same task, unchanged and still in the chat (about ${n(reads.againTokens)} tokens each time they're sent)` : " · none repeated while the first was still in the chat") +
    (reads.afterCut ? ` · ${reads.afterCut} again after the first read was cut` : "") + ".");
  return lines;
}

/** A call's arguments, or {} when they aren't JSON. @param {any} call */
function argumentsOf(call) {
  try { const args = JSON.parse(call.function?.arguments || "{}"); return args && typeof args === "object" ? args : {}; } catch { return {}; }
}

/** Gateways spell an ordinary end or a length limit several ways. A partial
 * answer cannot authorize changes or complete a worker's assignment.
 * @param {unknown} value */
function replyEnd(value) {
  const reason = String(value || "").trim().toLowerCase();
  if (["length", "max_tokens", "max_output_tokens", "truncated"].includes(reason)) return "length";
  if (["", "stop", "tool_calls", "tool_call", "function_call", "end_turn", "tool_use", "stop_sequence",
    "eos_token", "eos", "completed", "complete", "end_of_sequence"].includes(reason)) return "";
  return reason;
}

/** Finish reasons that mean the model wanted a tool, not that it had finished writing. */
const TOOL_FINISH = new Set(["tool_calls", "tool_call", "function_call", "tool_use"]);

/**
 * Why a summary can't stand in for the turns it covers, for the person to read; "" when it can. A summary has to end
 * normally. A stream always says how it finished, so one that doesn't may have been cut short. An answer sent whole
 * (stream: false) came back complete, and some gateways leave its finish out: with words and no tool calls it stands,
 * unless it says it ended some other way.
 * @param {any} reply @param {boolean} [whole] the answer came back whole, not streamed
 */
function summaryProblem(reply, whole = false) {
  if (!reply) return "no summary came back";
  const raw = String(reply.finishReason ?? "").trim().toLowerCase();
  if (reply.calls?.length || TOOL_FINISH.has(raw)) return "the summary asked to use a tool instead";
  if (!raw && !whole) return "the summary didn't say it had finished";
  const reason = replyEnd(raw);
  if (reason === "length") return "the summary was cut off at the output limit";
  if (reason) return `the summary ended early (${reason.replace(/[^\w -]/g, "").slice(0, 40)})`;
  if (!String(reply.content || "").trim()) return "the summary was empty";
  return "";
}

/**
 * A later change in the same reply can assume an earlier edit already happened.
 * Compare both the requested names and resolved paths. Scope admission can fail
 * on a protected file without making that file overlap every other target.
 * @param {Host} host
 */
function editDependencies(host) {
  /** @param {string[]} paths */
  const identify = paths => {
    const names = paths.filter(p => typeof p === "string" && p.trim());
    try {
      const resolved = host.changePaths ? host.changePaths(names) : host.resolveScope?.(names);
      if (Array.isArray(resolved) && resolved.length) return { names, resolved };
    } catch { /* compare the names if the host cannot resolve them */ }
    return { names, resolved: null };
  };
  /** @type {ReturnType<typeof identify>[]} */
  const failed = [];
  /** @type {{scope: ReturnType<typeof identify>, saved: string[]}[]} */
  const completed = [];
  /** @param {ReturnType<typeof identify>} a @param {ReturnType<typeof identify>} b */
  const overlaps = (a, b) => a.resolved && b.resolved
    ? scopesOverlap(a.resolved, b.resolved) : scopesOverlap(a.names, b.names);
  let unknown = false, failedEdit = false;
  return {
    /** A direct edit with no usable path could have targeted any file. */
    direct(/** @type {string} */ path) {
      failedEdit = true;
      if (!pathKey(path)) unknown = true;
      else failed.push(identify([path]));
    },
    /** An editor refused before it had a scope cannot have modified a file.
     * A successful report alone is not evidence of a save. */
    editor(/** @type {any} */ paths, /** @type {ToolResult} */ result) {
      const scope = identify(Array.isArray(paths) ? paths : []);
      if (scope.names.length && !result.failed && !result.partial) {
        const saved = (result.changes || [result.change]).map(c => c?.path).filter(p => typeof p === "string" && p.trim());
        if (saved.length) { completed.push({ scope, saved }); return; }
      }
      failedEdit = true;
      if (scope.names.length) failed.push(scope);
    },
    // Saving one file in a worker's assignment cannot validate moving or
    // deleting another. Leave that decision to the next reply.
    blocksMove(/** @type {string} */ source) {
      if (failedEdit || !completed.length) return failedEdit;
      const target = identify([source]);
      return completed.some(({ scope, saved }) => {
        if (!overlaps(scope, target)) return false;
        const paths = identify(saved);
        const keys = new Set((paths.resolved || paths.names).map(normalizeLockPath));
        return !(target.resolved || target.names).some(p => keys.has(normalizeLockPath(p)));
      });
    },
    blocksAll: () => unknown,
    blocks(/** @type {string[]} */ paths) {
      if (unknown || !failed.length) return unknown;
      const current = identify(paths);
      return failed.some(previous => overlaps(previous, current));
    },
  };
}

/** A path as given, for comparing two calls' (slashes and case aside). @param {unknown} given */
function pathKey(given) {
  return typeof given === "string" ? given.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase() : "";
}

/**
 * A Tool model's Assist twin, to write summaries and titles free of the allowance: "" when there's none on offer, or
 * your organization's model filter doesn't allow it. @param {string} model @param {Settings} settings
 */
function twinOf(model, settings) {
  const twin = settings.assistTwinOf ? String(settings.assistTwinOf(model) || "") : "";
  if (!twin || twin === model) return "";
  if (settings.modelAllowed && !settings.modelAllowed(twin)) return "";
  return twin;
}

/** The model a chat uses: its own choice, unless the organisation enforces one. @param {Chat} chat @param {any} settings */
function modelOf(chat, settings) {
  return settings.modelLocked ? settings.model : chat.model || settings.model;
}

/**
 * Takes your message at `index` out of the chat: with its turn (its steps and answer, up to your next message), or with
 * everything after it too (`rest`, for Edit). Files the turn changed are left as they are: only the conversation forgets.
 * Not a message that's been summarised (it's part of the summary), nor a "carry on" (it belongs to the turn before).
 * An Assist session that held the removed messages no longer matches the chat, so the next request carries it over.
 * @param {Chat} chat @param {number} index @param {boolean} [rest] @returns {string | null} what you typed, or null if it can't
 */
function removeTurn(chat, index, rest = false) {
  const message = chat.messages[index];
  if (!message || message.role !== "user" || message.meta?.resume) return null;
  if (chat.compaction && index < chat.compaction.through) return null;
  let end = chat.messages.length;
  if (!rest) {
    for (let at = index + 1; at < chat.messages.length; at++) {
      if (chat.messages[at].role === "user" && !chat.messages[at].meta?.resume) { end = at; break; }
    }
  }
  const removed = chat.messages.splice(index, end - index);
  if (end >= chat.messages.length + (end - index)) delete chat.limitHit; // the last turn went: its pause with it
  const epoch = chat.compaction ? chat.compaction.through : 0;
  const c = /** @type {any} */ (chat);
  if (chat.messages.length <= epoch) delete c.cachePrefix;
  else if (c.cachePrefix && removed.some((m) => m.meta?.systemUpdate)) {
    // A removed turn carried a pinned-prefix delta; reset liveHash to the pinned baseline so active changes are re-delivered on the next turn.
    c.cachePrefix.liveHash = hashText(c.cachePrefix.system);
    delete c.cachePrefix.liveText;
  }
  if (removed.some((m) => m.role === "tool" && m.meta?.keep)) delete c.agentsSeen;
  chat.updated = Date.now();
  return String(message.meta?.typed ?? message.content);
}

/** How many of your messages come after the one at `index` (what Edit would take with it). @param {Chat} chat @param {number} index */
function laterMessages(chat, index) {
  return chat.messages.slice(index + 1).filter((m) => m.role === "user" && !m.meta?.resume).length;
}

/**
 * Whether a reply failed the way Resume mends: partway, with what had arrived kept as the chat's last message, and for
 * a reason that passes (the stream ended early, the connection dropped, the gateway went quiet). Not a Stop, not a
 * used-up allowance, and not a failure that would only repeat (a refused key, a model that isn't there).
 * @param {Chat} chat @param {any} error @param {AbortSignal} signal
 */
function cutOffPartway(chat, error, signal) {
  if (signal.aborted || error instanceof Cancelled || !error?.transient || error.exhausted) return false;
  const last = chat.messages[chat.messages.length - 1];
  return last?.role === "assistant" && !!last.meta?.incomplete;
}

/**
 * Where the current task started: the latest message you typed. Resume's "carry on" goes on the
 * same task, so its results keep their in-task protection and it isn't summarised partway. @param {Chat} chat
 */
function taskStart(chat) {
  for (let index = chat.messages.length - 1; index >= 0; index--) {
    if (chat.messages[index].role === "user" && !chat.messages[index].meta?.resume) return index;
  }
  return 0;
}

/** Rebuild per-turn skipped `ask_user` canonical keys from persisted valid skipped records since `taskStart(chat)`. @param {Chat} chat */
function skippedAskKeys(chat) {
  /** @type {Set<string>} */
  const keys = new Set();
  if (!Array.isArray(chat?.messages) || !chat.messages.length) return keys;
  const from = taskStart(chat);
  for (let i = from; i < chat.messages.length; i++) {
    const m = chat.messages[i];
    if (m?.role === "tool" && validRecord(m.meta?.ask) && m.meta.ask.status === "skipped") {
      keys.add(canonicalKey(m.meta.ask));
    }
  }
  return keys;
}

/** Follow the initiating user message through Resume, compaction and model switches.
 * @param {Chat | undefined} chat @param {any} [settings] */
function allowsDelegation(chat, settings) {
  const meta = chat?.messages?.length ? chat.messages[taskStart(chat)]?.meta : null;
  return settings?.allowDelegate !== false && !settings?.isSubagent && !meta?.direct && !meta?.workersClosed;
}

/** Additional context granted to a particular turn must not travel with
 * a worker to a later task, even after the initiating run has ended.
 * A closed task may keep a previously shown list on a pinned prefix. That
 * exception is purely for display and never enables a worker call.
 * @param {Chat} chat @param {any} settings @param {boolean} [display] */
function allowsWorkerHistory(chat, settings, display = false) {
  const meta = chat?.messages?.[taskStart(chat)]?.meta;
  return (display ? offersDelegation(chat, settings) : allowsDelegation(chat, settings))
    && !meta?.coordinated && !meta?.visualFrame;
}

/** An automatic refusal still blocks execution, but keep an already pinned tool
 * list stable. An explicit /direct task always removes both rule and tool.
 * @param {Chat} chat @param {any} settings */
function offersDelegation(chat, settings) {
  if (allowsDelegation(chat, settings)) return true;
  const meta = chat?.messages?.length ? chat.messages[taskStart(chat)]?.meta : null;
  const prefix = /** @type {any} */ (chat)?.cachePrefix;
  return !!meta?.workersClosed && !meta.direct && !meta.hideWorkers && allowsDelegation(undefined, settings)
    && canReusePrefix(chat, prefix, !!settings?.readOnly, settings?.hasDocs !== false, true, settings?.hasGit !== false)
    && epochCacheSettings(chat, settings).cacheDiscount === "on";
}

/**
 * An Assist reply's requests as stored tool calls, with ids not used yet in this chat (no extra_content: Assist has no
 * signatures). @param {Chat} chat @param {{name: string, args: any}[]} calls
 */
function assistCalls(chat, calls) {
  const used = new Set(chat.messages.flatMap((m) => (m.tool_calls || []).map((/** @type {any} */ c) => c.id)));
  const stamp = Date.now().toString(36);
  return calls.map((call, n) => ({ id: unique(`assist_${stamp}_${n}`, used), type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args) } }));
}

/**
 * An Assist reply cut off partway (the chat's last message, kept as incomplete): the requests in it that arrived whole,
 * read as one cut at the length limit is (a last one that had to be pieced together isn't run), become its tool calls,
 * to run as any reply's do. With them goes what the model is told: the request that broke off (and any after it), or that
 * the rest of the reply didn't arrive. Null when none arrived whole. @param {Chat} chat
 */
function partwayStep(chat) {
  const cut = chat.messages[chat.messages.length - 1];
  const parsed = parseReply(cut.meta?.raw ?? cut.content, { cutOff: true });
  if (!parsed.calls.length) return null;
  cut.content = parsed.visible;
  cut.tool_calls = assistCalls(chat, parsed.calls);
  // A request that couldn't be used with none after it is the one the cut broke off; one further back was wrong as written.
  const unread = parsed.problem ? ASSIST.unread(parsed.after ? parsed.problem : ASSIST.dropped, parsed.after) : ASSIST.restLost;
  return { reply: { content: parsed.visible, calls: cut.tool_calls, finishReason: "" }, assistant: cut, unread };
}

/** Whether this turn has already asked for a request a reply only described (ASSIST.promised). @param {Chat} chat */
function nudged(chat) {
  return chat.messages.slice(taskStart(chat)).some((m) => m.role === "user" && m.meta?.nudge);
}

/** Where the current turn starts, as the API counts turns: the latest user message (Resume's included). @param {Chat} chat */
function lastUser(chat) {
  for (let index = chat.messages.length - 1; index >= 0; index--) if (chat.messages[index].role === "user") return index;
  return 0;
}

/**
 * The note Solder used to put in place of a long argument (before 0.2.18), should a model still write one as the text
 * of a change: it isn't text, and must never reach a file. @param {any} args
 */
function standInArgument(args) {
  return Object.values(args || {}).some((value) => typeof value === "string" && /^\s*\[Solder: [\d,.]+ lines?, left out of this copy of the chat\b/.test(value));
}

/**
 * A result as the model gets it: whole, or (once cut) its stand-in plus what must be kept.
 * @param {Stored} message @param {boolean} [earlier] it's from an earlier task (a later turn may have changed files on disk)
 */
function resultText(message, earlier = false) {
  if (!message.meta?.stub) return message.content;
  // Cut because a later read covers it, or a later write_file holds the file's text: the stand-in points at that, and
  // doesn't say to read again. In an earlier task it falls back to a plain stub so a new turn checks disk if needed.
  const stand = message.meta.superseded ? TEXTS.superseded(message.meta.summary)
    : message.meta.writtenOver && !earlier ? TEXTS.writtenOver(message.meta.summary) : TEXTS.stub(message.meta.summary);
  return stand + (message.meta.keep ? "\n\n" + message.meta.keep : "");
}

/**
 * The lines a read_file result brought back, by its summary as read_file words it for a file's text: "Read a.js · lines
 * 10–50 of 400" (part of it) or "Read a.js · 400 lines" (all of it). Null for any other result, which holds no lines of
 * the file: a read past its end, a skill (or one already in the chat). @param {Stored} message
 */
function linesRead(message) {
  const read = /^Read\b.*? · (?:lines ([\d,]+)–([\d,]+) of [\d,]+|[\d,]+ lines?)(?: · |$)/.exec(String(message.meta?.summary ?? ""));
  if (!read) return null;
  return { from: read[1] ? Number(read[1].replace(/,/g, "")) : 1, to: read[2] ? Number(read[2].replace(/,/g, "")) : Infinity };
}

/** read_file's note on a long line it showed only the start of (RESULTS.longLine), as a pattern for either wording. */
const SHORTENED_LINE = new RegExp([true, false].map((readable) => RESULTS.longLine(98765, 43210, readable)
  .replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/98765/g, "\\d+").replace(/43,?210/, "[\\d,]+")).join("|"));

/** Tools whose succeeded result can supersede stale earlier copies in the chat. */
const SUPERSEDE_TOOLS = new Set(["read_file", "write_file", "edit_file", "changes", "symbols"]);

/** Extract the path argument from a call, accounting for argument aliases (file_path, file, …). @param {any} args */
function argPath(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.path === "string" && args.path) return args.path;
  for (const alias of ALIASES.path || []) {
    if (typeof args[alias] === "string" && args[alias]) return args[alias];
  }
  return "";
}

/** Stubbable content length of a tool message, excluding any trailing `meta.keep` block. @param {Stored} message */
function stubbableLen(message) {
  const keepLen = message.meta?.keep && String(message.content).endsWith(String(message.meta.keep))
    ? String(message.meta.keep).length + 2 : 0;
  return Math.max(0, String(message.content || "").length - keepLen);
}

/**
 * Cut stale earlier tool results once a newer call supersedes them (across turns since compaction):
 * - read_file: a newer whole covering read cuts earlier covered reads of the same file (matching aliases & onlyOfName);
 * - write_file: a whole-file write cuts earlier reads of the same file;
 * - changes: a newer changes snapshot for the same path cuts earlier snapshots;
 * - symbols (outline): a newer outline for the same file cuts earlier outlines;
 * - edit_file: a succeeded edit cuts earlier failed edit_file error dumps (e.g. notFound context lines) on the same file.
 * Preserves `meta.keep` (e.g. folder AGENTS.md) because `resultText()` always retains `meta.keep` beside the stand-in.
 * @param {Chat} chat @returns {number} how many older copies were cut
 */
function supersedeReads(chat) {
  /** @type {Map<string, {name: string, args: any}>} */
  const calls = new Map();
  /** @type {Map<string, {from: number, to: number, message: Stored}[]>} */
  const seenReads = new Map();
  /** @type {Map<string, Stored[]>} */
  const seenChanges = new Map();
  /** @type {Map<string, Stored[]>} */
  const seenOutlines = new Map();
  /** @type {Map<string, Stored[]>} */
  const failedEdits = new Map();
  let cut = 0;
  const stubIfBig = (/** @type {Stored} */ old, /** @type {"superseded" | "writtenOver" | ""} */ flag = "") => {
    if (old.meta?.stub || stubbableLen(old) <= STUB_MIN_CHARS) return;
    old.meta.stub = true;
    if (flag) old.meta[flag] = true;
    cut++;
  };
  const start = chat.compaction ? chat.compaction.through : 0;
  for (const message of chat.messages.slice(start)) {
    for (const call of message.tool_calls || []) calls.set(call.id, { name: call.function?.name, args: argumentsOf(call) });
    if (message.role !== "tool") continue;
    const call = calls.get(String(message.tool_call_id));
    if (!call || !SUPERSEDE_TOOLS.has(call.name)) continue;
    if (message.meta?.failed) {
      if (call.name === "edit_file") {
        const key = pathKey(argPath(call.args));
        if (key) {
          const list = failedEdits.get(key) || [];
          list.push(message);
          failedEdits.set(key, list);
        }
      }
      continue;
    }
    if (message.meta?.undone) continue;
    if (call.name === "edit_file") {
      const key = pathKey(argPath(call.args));
      if (key) {
        for (const old of failedEdits.get(key) || []) stubIfBig(old);
        failedEdits.delete(key);
      }
      continue;
    }
    if (call.name === "changes") {
      const key = pathKey(argPath(call.args));
      for (const old of seenChanges.get(key) || []) stubIfBig(old, "superseded");
      seenChanges.set(key, [message]);
      continue;
    }
    if (call.name === "symbols") {
      if (call.args.name) continue; // only file outlines (no symbol name)
      const shown = /^Outline of (.+?) · /.exec(String(message.meta?.summary ?? ""))?.[1];
      const key = pathKey(shown || argPath(call.args));
      if (!key) continue;
      for (const old of seenOutlines.get(key) || []) stubIfBig(old, "superseded");
      seenOutlines.set(key, [message]);
      continue;
    }
    // read_file or write_file
    const shownRead = call.name === "read_file" ? /^Read (.+?) · /.exec(String(message.meta?.summary ?? ""))?.[1] : "";
    const key = pathKey(shownRead || argPath(call.args));
    if (!key) continue;
    if (call.name === "write_file") {
      for (const old of seenReads.get(key) || []) stubIfBig(old.message, "writtenOver");
      seenReads.delete(key);
      continue;
    }
    const now = linesRead(message);
    if (!now) continue; // no lines of the file came back (past its end, a skill): it covers nothing
    const before = seenReads.get(key) || [];
    // A read that came back capped (its middle left out), or with long lines shown only by their start, doesn't hold
    // all the lines it names.
    const whole = !message.meta?.stub && message.content.length < MAX_RESULT_CHARS && !SHORTENED_LINE.test(message.content);
    if (whole) {
      for (const old of before) {
        if (old.from >= now.from && old.to <= now.to) stubIfBig(old.message, "superseded");
      }
    }
    seenReads.set(key, [...before, { ...now, message }]);
  }
  return cut;
}

/**
 * Cut older large results to one-line stand-ins once the chat's results pass the budget (sticky).
 * When prompt caching is active (`cacheDiscount === "on"`), normal trimming is skipped so the prompt prefix stays
 * byte-for-byte append-only until compaction — EXCEPT past the last-resort IN_TASK_CEILING × compactAt safety cut
 * (prevents unrecoverable HTTP 400 context-length loops on runaway single tasks). On uncached gateways, earlier tasks'
 * results are cut past KEEP_RESULTS_TOKENS + TRIM_SLACK_TOKENS; this task's stay whole up to IN_TASK_CEILING × compactAt.
 * @param {Chat} chat @param {number} [compactAt] @param {{cacheDiscount?: string | null}} [options]
 */
function trim(chat, compactAt = 100_000, options = {}) {
  const cached = options?.cacheDiscount === "on";
  const start = chat.compaction ? chat.compaction.through : 0;
  let latest = chat.messages.length - 1;
  while (latest >= start && chat.messages[latest].role === "tool") latest--;
  const turn = lastUser(chat);
  for (let index = latest - 1; index > Math.max(start, turn); index--) {
    if (chat.messages[index].role === "assistant" && chat.messages[index].tool_calls?.length) { latest = index; break; }
  }
  const fresh = new Set(chat.messages.slice(latest + 1));
  const ratio = chat.tokenRatio || 1;
  // What this task read stays whole up to the in-task ceiling (cutting it mid-task makes models read it again).
  const thisTask = new Set(chat.messages.slice(Math.max(start, taskStart(chat))));
  const ceiling = compactAt * IN_TASK_CEILING;
  const results = chat.messages.slice(start).filter((m) => m.role === "tool" && !m.meta?.stub);
  const whole = results.reduce((sum, m) => sum + estimate(m.content), 0) * ratio;
  if (whole <= (cached ? ceiling : KEEP_RESULTS_TOKENS + TRIM_SLACK_TOKENS)) return false;
  let kept = 0;
  let cut = false;
  for (let index = results.length - 1; index >= 0; index--) {
    const message = results[index];
    kept += estimate(message.content) * ratio;
    const budget = cached ? compactAt : thisTask.has(message) ? ceiling : KEEP_RESULTS_TOKENS;
    const keepLen = message.meta?.keep && String(message.content).endsWith(String(message.meta.keep)) ? String(message.meta.keep).length + 2 : 0;
    if (!fresh.has(message) && !message.meta?.ask && kept > budget && message.content.length - keepLen > STUB_MIN_CHARS) {
      message.meta.stub = true;
      cut = true;
    }
  }
  return cut;
}

/** Prompt caching mode setting: "auto" (live detector), "on" (append-only prefix), or "off" (uncached trimming). @param {unknown} value @returns {"auto" | "on" | "off"} */
function promptCachingOf(value) {
  const mode = String(value ?? "").trim().toLowerCase();
  return mode === "on" || mode === "off" ? mode : "auto";
}

/** Effective cache-discount state combining configured mode and live detected verdict. @param {unknown} mode @param {string | null | undefined} detected @returns {"on" | "off" | null} */
function effectiveCacheDiscount(mode, detected) {
  const chosen = promptCachingOf(mode);
  if (chosen === "on" || chosen === "off") return chosen;
  return detected === "on" || detected === "off" ? detected : null;
}

/**
 * How much of the cached tokens' cost was taken off: ~0 when cached tokens cost the same as uncached ones,
 * ~0.75-0.9+ when discounted. @param {number} tokens @param {number} charged @param {number} cached
 */
function discountShare(tokens, charged, cached) {
  return cached > 0 ? (tokens - charged) / cached : 0;
}

/** "on", "off", or null when the numbers don't clearly say. @param {number} share */
function discountVerdict(share) {
  return share < 0.25 ? "off" : share > 0.5 ? "on" : null;
}

/**
 * Watches whether the gateway discounts cached prompt tokens by comparing reported token usage against
 * rate-limit allowance charges (both per-request `used` headers on complete replies and allowance drops
 * across streamed stretches). No vscode import: tested under plain node.
 */
class CacheDiscount {
  /** @param {any} [saved] */
  constructor(saved = null) {
    /** @type {{value: "on" | "off", asOf: string, how: string, share?: number} | null} */
    this.state = null;
    /** @type {{tokens: number, cached: number, remaining: number, bucket: string} | null} */
    this.anchor = null;
    this.counted = { tokens: 0, cached: 0 };
    /** @type {"on" | "off" | null} hysteresis: 2 consecutive opposing verdicts required to flip an established state */
    this._pending = null;
    this.reset(saved);
  }

  /** @param {any} [saved] */
  reset(saved = null) {
    const share = saved && Number.isFinite(saved.share) && saved.share >= 0 && saved.share <= 1
      ? Math.round(saved.share * 100) / 100 : undefined;
    this.state = saved && (saved.value === "on" || saved.value === "off") && typeof saved.asOf === "string"
      ? { value: saved.value, asOf: saved.asOf, how: String(saved.how || "").slice(0, 200), ...(share !== undefined ? { share } : {}) }
      : null;
    this.anchor = null;
    this.counted = { tokens: 0, cached: 0 };
    this._pending = null;
  }

  /** Drop any in-progress streamed stretch without clearing the established discount state (e.g. concurrent Tool runs). */
  resetStretch() {
    this.anchor = null;
  }

  /**
   * Record one billed Tool-lane reply. Returns `{ changed, state }` when a clear verdict is measured, else null.
   * @param {number} total @param {number} cached @param {{bucket: string, remaining: number, used?: number} | null | undefined} credits @param {number} [prompt]
   */
  record(total, cached, credits, prompt = 0) {
    if (!credits || !Number.isFinite(credits.remaining) || !(total > 0)) return null;
    const bucket = String(credits.bucket || "");
    if (/\brequests?\b/i.test(bucket)) return null; // request-count buckets cannot measure token cache discounts
    const promptNow = Number.isFinite(prompt) && prompt > 0 ? prompt : 0;
    const before = { tokens: this.counted.tokens, cached: this.counted.cached };
    this.counted.tokens += total;
    this.counted.cached += Math.max(0, cached || 0);
    const used = Number.isFinite(credits.used) && /** @type {number} */ (credits.used) > 0 ? /** @type {number} */ (credits.used) : 0;
    /** @type {{value: "on" | "off", how: string, share: number} | null} */
    let found = null;
    const minCached = Math.max(CHECK_CACHED, Math.round(total * CHECK_CACHED_SHARE));
    if (used && cached >= minCached) {
      const share = discountShare(total, used, cached);
      const value = share <= 1.05 ? discountVerdict(share) : null;
      if (value) {
        found = { value, share: Math.round(Math.min(1, Math.max(0, share)) * 100) / 100,
          how: `one request: ${total.toLocaleString("en-US")} tokens with ${cached.toLocaleString("en-US")} cached, charged ${used.toLocaleString("en-US")}` };
      }
    }
    // Streamed replies send headers before generation (showing allowance BEFORE this reply, sometimes minus an upfront prompt pre-hold);
    // complete replies include `used` (AFTER).
    const counted = used ? this.counted : before;
    if (!this.anchor || this.anchor.bucket !== bucket || credits.remaining > this.anchor.remaining) {
      this.anchor = { tokens: counted.tokens, cached: counted.cached, remaining: credits.remaining, bucket, prompt: used ? 0 : promptNow };
    } else {
      const spent = this.anchor.remaining - credits.remaining;
      const stretchTokens = counted.tokens - this.anchor.tokens;
      const stretchCached = counted.cached - this.anchor.cached;
      if (stretchCached >= STRETCH_CACHED && stretchTokens >= STRETCH_TOKENS) {
        const anchorPrompt = Number(/** @type {any} */ (this.anchor).prompt) || 0;
        const holdDelta = !used && promptNow > 0 && anchorPrompt > 0 ? Math.max(0, promptNow - anchorPrompt) : 0;
        const spentLow = Math.max(0, spent - holdDelta);
        // Guard against another client sharing the same API key during the stretch (spentLow >> stretchTokens)
        // and require both ends of a possible upfront prompt pre-hold interval to agree on the verdict.
        if (!found && spent >= 0 && spentLow <= stretchTokens * 1.15) {
          const shareLow = discountShare(stretchTokens, spent, stretchCached);
          const shareHigh = discountShare(stretchTokens, spentLow, stretchCached);
          const vLow = discountVerdict(shareLow);
          const vHigh = discountVerdict(shareHigh);
          if (vLow && vLow === vHigh && shareLow <= 1.05) {
            const share = Math.min(1, Math.max(0, (shareLow + Math.min(1, shareHigh)) / 2));
            found = { value: vLow, share: Math.round(share * 100) / 100,
              how: `${stretchTokens.toLocaleString("en-US")} tokens with ${stretchCached.toLocaleString("en-US")} cached, allowance down ${spent.toLocaleString("en-US")}` };
          }
        }
        this.anchor = { tokens: counted.tokens, cached: counted.cached, remaining: credits.remaining, bucket, prompt: used ? 0 : promptNow };
      }
    }
    if (!found) return null;
    const prev = this.state?.value ?? null;
    // Hysteresis: require 2 consecutive opposing verdicts before flipping an already-established state.
    if (prev !== null && found.value !== prev) {
      if (this._pending !== found.value) {
        this._pending = found.value;
        return null;
      }
    }
    this._pending = null;
    this.state = { value: found.value, asOf: new Date().toISOString(), how: found.how, share: found.share };
    return { changed: found.value !== prev, state: this.state };
  }
}

/** A tool's output, capped (head and tail) so no single result can swamp the chat. @param {string} text @param {number} [limit] */
function capped(text, limit = MAX_RESULT_CHARS) {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.8);
  const tail = limit - head;
  return text.slice(0, head) + "\n\n" + TEXTS.resultCut(text.length - head - tail) + "\n\n" + text.slice(-tail);
}

/** Short deterministic hash for comparing live vs pinned system prompts without persisting extra copies. @param {string} text */
function hashText(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

/** Top-level Solder systemPrompt section anchors (won't split on headings inside AGENTS.md). */
const SYSTEM_SECTION = /\n\n(?=# (?:Subagent role|Read-only mode|The workspace|Project instructions \([^)\n]+\)|The user's rules|The PC|The Brain(?: \(read-only\))?)\n|# Docs\nThe user keeps reference documentation|# Skills\n(?:The user's skills:|The user has no skills yet\.))/g;

/**
 * Parse a Solder systemPrompt into keyed sections so mid-chat updates can be sent as compact deltas without
 * mutating message [0]. @param {string} text @returns {{key: string, text: string}[]}
 */
function parseSystemSections(text) {
  const parts = String(text || "").split(SYSTEM_SECTION);
  if (parts.length <= 1) return [];
  return parts.map((chunk, idx) => {
    if (idx === 0) return { key: "__preamble__", text: chunk };
    const line = chunk.split("\n", 1)[0].trim();
    return { key: line, text: chunk };
  });
}

/**
 * Compute only the changed, added or removed sections between an earlier and a newer Solder systemPrompt.
 * Falls back to returning the full `live` text for non-standard prompts (such as tests).
 * @param {string} previous @param {string} live
 */
function systemDelta(previous, live) {
  if (previous === live) return "";
  const prevSections = parseSystemSections(previous);
  const liveSections = parseSystemSections(live);
  if (!prevSections.length && !liveSections.length) return String(live || "").trim();
  const prevMap = new Map(prevSections.map((s) => [s.key, s.text]));
  const liveMap = new Map(liveSections.map((s) => [s.key, s.text]));
  /** @type {string[]} */
  const changes = [];
  for (const section of liveSections) {
    if (prevMap.get(section.key) !== section.text) changes.push(section.text);
  }
  for (const section of prevSections) {
    if (!liveMap.has(section.key) && section.key !== "__preamble__") changes.push(`Removed: ${section.key}`);
  }
  return changes.join("\n\n");
}

/**
 * Effective prompt-caching mode and compaction threshold for `chat`'s current compaction epoch.
 * While `promptCaching` is `"auto"` (or omitted) and an epoch already pinned a warm `cachePrefix`,
 * keep `"on"` and the epoch's `compactAt` steady until compaction/new-chat so a mid-epoch `"auto"`
 * verdict flip never unpins message [0], busts the KV cache, or abruptly halves `compactAt`.
 * An explicit user `"off"` setting still takes effect immediately.
 * @param {Chat} chat @param {any} settings
 */
function epochCacheSettings(chat, settings) {
  const explicitOff = settings?.promptCaching !== undefined && promptCachingOf(settings.promptCaching) === "off";
  const epoch = chat.compaction ? chat.compaction.through : 0;
  const p = /** @type {any} */ (chat).cachePrefix;
  if (!explicitOff && p && typeof p.system === "string" && p.epoch === epoch && chat.messages.length > epoch) {
    return {
      cacheDiscount: "on",
      compactAt: Number.isFinite(p.compactAt) && p.compactAt > 0 ? p.compactAt : settings?.compactAt,
    };
  }
  return { cacheDiscount: settings?.cacheDiscount ?? null, compactAt: settings?.compactAt };
}

/** The preview also decides whether a request can skip rebuilding the live system.
 * Keep it in sync with the request path when a saved prefix becomes invalid.
 * Mirror SIM-023's `hasDocs` rule for `hasGit`: gaining Git (`false → true`) refreshes immediately so `changes` is
 * offered, while losing Git (`true → false`) keeps the warm prefix intact (avoiding KV cache busts on folder switches
 * or transient share probes; `changes` safely refuses in non-Git folders).
 * @param {Chat} chat @param {any} p @param {boolean} readOnly @param {boolean} hasDocs @param {boolean} allowDelegate @param {boolean} [hasGit] */
function canReusePrefix(chat, p, readOnly, hasDocs, allowDelegate, hasGit = false, brainMode = "off") {
  return !!p && typeof p.system === "string"
    && p.epoch === (chat.compaction ? chat.compaction.through : 0) && chat.messages.length > p.epoch
    && p.readOnly === readOnly && !(hasDocs && !p.hasDocs) && !(hasGit && p.hasGit === false)
    && (p.brainMode || "off") === brainMode
    && !!p.allowDelegate === allowDelegate && (!allowDelegate || p.workerRules === WORKER_RULES);
}

/**
 * Read-only view of the active pinned prefix (system + tools) for diagnostics, breakdown and compaction checks
 * without mutating `chat`. @param {Chat} chat @param {string} liveSystem @param {any} settings
 */
function pinnedPrefixOf(chat, liveSystem, settings) {
  return executionPrefix(chat, settings, basePrefix(chat, liveSystem, settings));
}

/** Who may start anything: a writable Tool parent's own task, never a worker, Assist, read-only or coordinated work,
 * a note or an inspection. @param {Chat} chat @param {any} settings */
function mayExecute(chat, settings) {
  const task = chat?.messages?.[taskStart(chat)]?.meta;
  return !settings?.readOnly && !settings?.isSubagent && !task?.readOnlyTurn
    && !task?.visualFrame && !task?.coordinated
    && laneOf(modelOf(chat, settings), settings) === "tool";
}

/** @param {Chat} chat @param {any} settings */
function allowsTests(chat, settings) {
  const task = chat?.messages?.[taskStart(chat)]?.meta;
  return settings?.testRunner === true && !task?.testsDeclined && mayExecute(chat, settings);
}

/** @param {Chat} chat @param {any} settings */
function allowsRun(chat, settings) {
  return settings?.runEnabled === true && mayExecute(chat, settings);
}

/** Declining run_tests closes run_tests for that task through Resume. @param {Chat} chat @param {"testsDeclined"} flag */
function declineExecution(chat, flag) {
  const start = chat.messages[taskStart(chat)];
  start.meta = { ...start.meta, [flag]: true };
}

/** Who is offered run and run_tests: decided by the chat alone (a writable Tool parent), never by the task, so a /plan
 * or review, a note, an inspection, coordinated work or a decline leaves the cached prefix as it was. Whether a call
 * may start is still decided for each task (mayExecute), and refused when it may not (taskRefusal). @param {Chat} chat @param {any} settings */
function offersExecution(chat, settings) {
  return !settings?.readOnly && !settings?.isSubagent && laneOf(modelOf(chat, settings), settings) === "tool";
}

/** What the model is told when it asks to start something its task may not, though the tool was offered.
 * @param {Chat} chat @param {"run" | "run_tests"} name @param {string} label @returns {ToolResult} */
function taskRefusal(chat, name, label) {
  const task = chat?.messages?.[taskStart(chat)]?.meta;
  const texts = name === "run" ? RUN : TESTS;
  const summary = name === "run" ? "Command not run" : "Tests not run";
  if (name === "run_tests" && task?.testsDeclined) return { output: TESTS.declined, summary: summary + " (declined on this task)", failed: true };
  if (task?.readOnlyTurn) return { output: TEXTS.readOnlyTurn, summary: "Not run (plan/review): " + label, failed: true };
  return { output: texts.unavailable, summary, failed: true };
}

/** Who is offered `ask_user`: interactive Tool-lane parent chats (both read-only and write modes),
 * never subagents, Assist lane, or non-interactive background runs. Stable across parent turns to preserve KV cache.
 * @param {Chat} chat @param {any} settings */
function offersAskUser(chat, settings) {
  return !settings?.isSubagent && settings?.interactive !== false && laneOf(modelOf(chat, settings), settings) === "tool";
}

/** Transient capabilities, identical in the preview and actual request. Never write them to the chat's pinned prefix.
 * A prefix saved by another version (its first line differs) offers neither `run` nor `run_tests`.
 * @template {{system:string, tools:any[]}} T @param {Chat} chat @param {any} settings @param {T} prefix */
function executionPrefix(chat, settings, prefix) {
  const offer = offersExecution(chat, settings);
  const tests = offer && settings?.testRunner === true, run = offer && (settings?.runOffered ?? settings?.runEnabled) === true;
  const system = run ? runSystem(prefix.system, tests) : tests && testSystem(prefix.system);
  const ask = offersAskUser(chat, settings);
  const baseTools = prefix.tools.some((t) => t.function?.name === ASK_TOOL_NAME)
    ? prefix.tools.filter((t) => t.function?.name !== ASK_TOOL_NAME)
    : prefix.tools;
  const extra = [
    ...(ask ? [ASK.tool] : []),
    ...(system && tests ? [TESTS.tool] : []),
    ...(system && run ? [RUN.tool(tests)] : []),
  ];
  if (!system && !extra.length && baseTools === prefix.tools) return prefix;
  return { ...prefix, ...(system ? { system } : {}), tools: [...baseTools, ...extra] };
}

/** @param {Chat} chat @param {string} liveSystem @param {any} settings */
function basePrefix(chat, liveSystem, settings) {
  const liveReadOnly = !!settings?.readOnly;
  const liveHasDocs = settings?.hasDocs !== false;
  const liveHasGit = settings?.hasGit !== false;
  const liveAllowDelegate = offersDelegation(chat, settings);
  const liveBrainMode = settings?.brainMode || "off";
  const brainDefs = liveBrainMode !== "off" ? brainToolDefinitions(liveBrainMode === "read") : [];
  const p = /** @type {any} */ (chat).cachePrefix;
  if (epochCacheSettings(chat, settings).cacheDiscount === "on"
    && canReusePrefix(chat, p, liveReadOnly, liveHasDocs, liveAllowDelegate, liveHasGit, liveBrainMode)) {
    return { system: p.system, tools: [...toolDefinitions(p.readOnly, p.hasDocs, p.hasGit, liveAllowDelegate), ...brainDefs], pinned: true };
  }
  return { system: liveSystem, tools: [...toolDefinitions(liveReadOnly, liveHasDocs, liveHasGit, liveAllowDelegate), ...brainDefs], pinned: false };
}

/** A call's arguments checked against its definition. */
function parseArguments(/** @type {string} */ name, /** @type {string} */ text, /** @type {boolean} */ cutOff) {
  if (name === ASK_TOOL_NAME) {
    if (cutOff) return { args: {}, problem: ASK.invalid };
    let raw;
    try { raw = JSON.parse(text); } catch { return { args: {}, problem: ASK.invalid }; }
    const normalized = normalizeQuestion(raw);
    if (!normalized) return { args: {}, problem: ASK.invalid };
    return { args: normalized, problem: "" };
  }
  if (name === "run_tests") {
    if (cutOff) return { args: {}, problem: TEXTS.cutOff };
    let args;
    try { args = JSON.parse(text); } catch { return { args: {}, problem: `${TESTS.invalid} (arguments were not valid JSON)` }; }
    if (!args || typeof args !== "object" || Array.isArray(args)) return { args: {}, problem: `${TESTS.invalid} (arguments must be a JSON object)` };
    if (args.scratch === null) delete args.scratch;
    const problem = testArgsProblem(args);
    if (problem) return { args: {}, problem: `${TESTS.invalid} (${problem})` };
    const normalized = testFiles(args);
    if (!normalized) return { args: {}, problem: `${TESTS.invalid} (invalid files)` };
    args.files = normalized;
    return { args };
  }
  if (name === "run") {
    if (cutOff) return { args: {}, problem: TEXTS.cutOff };
    let args;
    try { args = JSON.parse(text); } catch { return { args: {}, problem: `${RUN.invalid} (arguments were not valid JSON)` }; }
    if (!args || typeof args !== "object" || Array.isArray(args)) return { args: {}, problem: `${RUN.invalid} (arguments must be a JSON object)` };
    if (args.cwd === null) delete args.cwd;
    if (args.timeout_seconds === null) delete args.timeout_seconds;
    if (args.explanation === null) delete args.explanation;
    if (typeof args.timeout_seconds === "string" && /^\d+(?:\.\d+)?$/.test(args.timeout_seconds)) {
      args.timeout_seconds = Number(args.timeout_seconds);
    }
    const problem = commandProblem(args);
    if (problem) return { args: {}, problem: `${RUN.invalid} (${problem})` };
    if (validCommand(args)) return { args };
    return { args: {}, problem: RUN.invalid };
  }
  const definition = Object.hasOwn(TOOLS, name)
    ? TOOLS[/** @type {keyof TOOLS} */ (name)]
    : Object.hasOwn(BRAIN_TOOLS_SPEC, name)
      ? BRAIN_TOOLS_SPEC[/** @type {keyof BRAIN_TOOLS_SPEC} */ (name)]
      : null;
  if (!definition) return { args: {}, problem: TEXTS.unknownTool(name, Object.keys(TOOLS)) };
  let args;
  try {
    if (cutOff && !(text && text.trim())) return { args: {}, problem: TEXTS.cutOff };
    args = text && text.trim() ? JSON.parse(text) : {};
  } catch {
    if (cutOff) return { args: {}, problem: TEXTS.cutOff };
    // The slips an Assist reply is forgiven are forgiven here too: a trailing comma, a Windows path's single
    // backslashes, a real line break inside a string, curly quotes. Refused, each cost a billed step to send again.
    try { args = decode(text); } catch { return { args: {}, problem: TEXTS.badArguments }; }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return { args: {}, problem: TEXTS.badArguments };
  const [, properties, required] = definition;
  // Another agent's name for an argument (file_path for path, old_string for old_text), when the tool's own isn't
  // given and that name isn't one of the tool's: taken as the tool's, as the Assist lane takes it.
  for (const arg of Object.keys(properties)) {
    if (arg in args) continue;
    const alias = (/** @type {Record<string, string[]>} */ (ALIASES)[arg] || []).find((other) => other in args && !Object.hasOwn(/** @type {any} */ (properties), other));
    if (alias) { args[arg] = args[alias]; delete args[alias]; }
  }
  // A Windows path with single backslashes: its \t and \n read as a tab and a line break, put back (paths only).
  pathsAsWritten(args);
  // Every missing argument at once, and any the tool doesn't take (old_string for old_text): one retry, not several.
  const ignored = Object.keys(args).filter((arg) => !Object.hasOwn(/** @type {any} */ (properties), arg));
  const absent = required.filter((arg) => args[arg] === undefined || args[arg] === null
    || (arg !== "new_text" && arg !== "content" && args[arg] === ""));
  if (absent.length) return { args, ignored, problem: TEXTS.missing(name, absent, ignored) };
  for (const [arg, value] of Object.entries(args)) {
    const schema = /** @type {any} */ (properties)[arg];
    if (!schema || value === null || value === undefined) continue;
    const type = schema.type;
    let ok = type === "integer" ? Number.isInteger(value) || (typeof value === "string" && /^\d+$/.test(value))
      : type === "boolean" ? typeof value === "boolean" || value === "true" || value === "false"
      : type === "array" ? Array.isArray(value) || (typeof value === "string" && /^\s*\[/.test(value))
      : typeof value === "string" || typeof value === "number";
    if (!ok) return { args, problem: TEXTS.wrongType(name, arg, type) };
    if (type === "integer" && typeof value === "string") args[arg] = Number(value);
    if (type === "boolean" && typeof value === "string") args[arg] = value === "true";
    if (type === "array" && typeof value === "string") {
      // Some models send a list as JSON text: read it, or say so.
      try { args[arg] = JSON.parse(value); } catch { return { args, problem: TEXTS.wrongType(name, arg, type) }; }
      if (!Array.isArray(args[arg])) return { args, problem: TEXTS.wrongType(name, arg, type) };
    }
    if (type === "string" && typeof value === "number") args[arg] = String(value);
  }
  if (name === "delegate") {
    args.mode = delegateMode(args);
    // Some models fill in optional string arguments even on fresh assignments.
    if (args.resume == null || !args.resume.trim()) delete args.resume;
  }
  return { args, ignored, problem: "" };
}

/** An id not used yet in this chat (some servers number calls call_0, call_1… every turn). @param {string} id @param {Set<string>} used */
function unique(id, used) {
  let out = id;
  for (let n = 2; used.has(out); n++) out = `${id}_${n}`;
  used.add(out);
  return out;
}

/** A call's identity for spotting repeats: the same arguments in any key order. @param {string} name @param {any} args */
function fingerprint(name, args) {
  return name + "\u0000" + JSON.stringify(Object.keys(args).sort().map((key) => [key, args[key]]));
}

/** A short label for a step line: "read_file src/a.js". */
function labelOf(/** @type {string} */ name, /** @type {any} */ args) {
  if (name === ASK_TOOL_NAME) {
    const q = typeof args?.question === "string" ? clipText(args.question, 80) : "";
    return q ? `Question: ${q}` : "Question";
  }
  if (name === "run_tests") return (args.scratch ? "Scratch tests" : "Workspace tests") + (args.files ? " · " + args.files.join(", ").slice(0, 120) : "");
  if (name === "run") {
    const raw = typeof args.command === "string" && args.command.trim()
      ? args.command
      : [args.program, ...(Array.isArray(args.args) ? args.args : [])].filter(word => typeof word === "string").join(" ");
    const shown = raw.replace(/\s+/g, " ").trim();
    return shown ? "Run " + (shown.length > 120 ? shown.slice(0, 119) + "…" : shown) + (args.cwd ? " · in " + String(args.cwd).slice(0, 60) : "") : "Run";
  }
  if (name === "brain_page") {
    const act = String(args.action || "");
    const detail = args.title || args.query || args.id || "";
    return `brain_page ${act}${detail ? " · " + String(detail).slice(0, 60) : ""}`.trim();
  }
  if (name === "recall_history") return `recall_history ${String(args.query || "").slice(0, 60)}`.trim();
  if (name === "queue_brain_maintenance") return "queue_brain_maintenance";
  if (name === "delegate") {
    const tag = delegateMode(args) === "edit" ? "[edit] " : "";
    const role = String(args.role || "").replace(/\s+/g, " ").trim();
    return role ? `delegate ${tag}${role.length > 72 ? role.slice(0, 71) + "…" : role}` : "delegate";
  }
  const what = args.name ? `${args.name}${args.find === "references" ? " (uses)" : ""} in ${args.path}`
    : args.from ? `${args.from} → ${args.to ?? "?"}` : args.docs ? `docs: ${args.query}` : args.path || args.glob || args.query || "";
  const shown = String(what).replace(/\s+/g, " ").trim();
  return shown ? `${name} ${shown.length > 80 ? shown.slice(0, 79) + "…" : shown}` : name;
}

/** The start of a chat for naming it: what you typed and the start of each answer (no tools, no files). @param {Stored[]} messages */
function titleExcerpt(messages) {
  const lines = [];
  let used = 0;
  for (const message of messages) {
    let text = "";
    let speaker = "";
    let cap = 0;
    if (message.role === "user" && !message.meta?.resume) { text = message.meta?.typed ?? message.content; speaker = "Me"; cap = 600; }
    else if (message.role === "assistant" && !message.tool_calls?.length && message.content.trim()) { text = message.content; speaker = "Assistant"; cap = 300; }
    else continue;
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (text.length > cap) text = text.slice(0, cap) + "…";
    const room = TITLE_EXCERPT_CHARS - used;
    if (room <= 40) break;
    const line = `${speaker}: ${text}`.slice(0, room);
    lines.push(line);
    used += line.length;
  }
  return lines.join("\n");
}

/** A usable title from the model's reply (two to eight words, no quotes or "Title:"), or "" to keep the old one. @param {string} reply */
function cleanTitle(reply) {
  let line = reply.split(/\r?\n/).find((l) => l.trim()) ?? "";
  line = line.replace(/^\s*(?:(?:#+|\*+|_+)\s*|title\s*:\s*)+/i, "");
  line = line.trim().replace(/^[*_`"'“”‘’]+|[*_`"'“”‘’]+$/g, "").trim();
  line = line.replace(/[.!?:;,]+$/, "").replace(/\s+/g, " ").trim();
  const words = line ? line.split(" ").length : 0;
  return line && line.length <= 60 && words >= 1 && words <= 8 ? line : "";
}

function titleFrom(/** @type {string} */ text) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? line.slice(0, 59) + "…" : line || "New chat";
}

/** Cached prompt tokens reported by OpenAI-compatible usage objects. @param {any} usage */
function cachedTokens(usage) {
  return Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens) || 0;
}

/** Implicit thinking tokens included in total_tokens outside completion_tokens (when reasoning_tokens isn't populated). @param {any} usage */
function implicitThinkingTokens(usage) {
  if (Number(usage?.completion_tokens_details?.reasoning_tokens) > 0) return 0;
  const total = Number(usage?.total_tokens) || 0;
  const prompt = Number(usage?.prompt_tokens) || 0;
  const completion = Number(usage?.completion_tokens) || 0;
  return total > 0 && prompt > 0 && total > prompt + completion ? total - prompt - completion : 0;
}

/** Reasoning/thinking tokens reported explicitly or inferred from total - prompt - completion. @param {any} usage */
function thinkingTokens(usage) {
  const explicit = Number(usage?.completion_tokens_details?.reasoning_tokens) || 0;
  return explicit > 0 ? explicit : implicitThinkingTokens(usage);
}

/** Supported Tool-lane reasoning effort levels, ordered lowest to highest. */
const EFFORT_LEVELS = /** @type {const} */ (["low", "medium", "high", "xhigh"]);

/** Thinking effort sent on the Tool lane: low by default (legacy "default" maps to "low"). @param {string | undefined} value @returns {"low" | "medium" | "high" | "xhigh"} */
function effortOf(value) {
  return value === "medium" || value === "high" || value === "xhigh" ? value : "low";
}

/** Return the higher of two reasoning effort tiers (low < medium < high < xhigh) so a workflow boost never downgrades high or xhigh. @param {string | undefined} base @param {string | undefined} boost */
function higherEffort(base, boost) {
  const rank = { low: 0, medium: 1, high: 2, xhigh: 3 };
  const a = effortOf(base);
  const b = effortOf(boost);
  return rank[b] > rank[a] ? b : a;
}

function estimateMessages(/** @type {any[]} */ messages) {
  return messages.reduce((sum, m) => sum + contentTokens(m.content) + estimate(JSON.stringify(m.tool_calls || "")) + 4, 0);
}

/** One stored message's size as it's sent. @param {Stored} message @param {boolean} [earlier]
 * @param {(image: any) => string | null} [imageUrl] */
function sizeOf(message, earlier = false, imageUrl) {
  let calls = message.tool_calls;
  if (earlier && calls?.some((/** @type {any} */ c) => c.extra_content !== undefined)) {
    calls = calls.map((/** @type {any} */ c) => {
      if (c.extra_content === undefined) return c;
      const { extra_content: _sig, ...rest } = c;
      return rest;
    });
  }
  const images = imageEstimate(message, imageUrl);
  return estimate(message.role === "tool" ? resultText(message, earlier) : message.role === "user" ? userText(message) + images.notice : message.content)
    + images.count * (earlier ? IMAGE_TOKENS_LOW : IMAGE_TOKENS)
    + estimate(JSON.stringify(calls || "")) + 4;
}

const WRAP_UP_RE = /^\d+ more repl(?:y|ies) with tool calls left for this message: finish up, then say what's done\.$/;

/**
 * Split any trailing Solder batch reminders (`groupChanges` / `wrapUp`) off a saved tool message tail.
 * @param {string} text
 */
function splitTrailingReminders(text) {
  /** @type {string[]} */
  const trailing = [];
  let cur = text;
  for (;;) {
    const cut = cur.lastIndexOf("\n\n");
    const tail = cut >= 0 ? cur.slice(cut + 2) : cur;
    if (tail === TEXTS.groupChanges || tail === TEXTS.wrapUp(0) || WRAP_UP_RE.test(tail)) {
      trailing.unshift(tail);
      cur = cut >= 0 ? cur.slice(0, cut) : "";
      continue;
    }
    break;
  }
  return { head: cur, trailing };
}

/**
 * Remove only the attached `meta.keep` block from a tool message's content for `transcriptOf()`,
 * handling both contiguous trailing `keep` (current format) and legacy saved messages where a
 * batch reminder (`groupChanges` / `wrapUp`) sat after `keep` or between an earlier note and a steer.
 * Never performs global substring deduplication over arbitrary tool output.
 * @param {string} content @param {string} keep @param {string} [steerText]
 */
function stripAttachedKeep(content, keep, steerText) {
  if (content === keep) return "";
  if (content.endsWith("\n\n" + keep)) return content.slice(0, content.length - keep.length - 2);
  if (content.endsWith(keep)) return content.slice(0, content.length - keep.length).trimEnd();
  // Legacy shape 1: <body?>\n\n<keep>\n\n<reminders>
  const { head, trailing } = splitTrailingReminders(content);
  if (trailing.length) {
    if (head === keep) return trailing.join("\n\n");
    if (head.endsWith("\n\n" + keep)) return [head.slice(0, head.length - keep.length - 2), ...trailing].filter(Boolean).join("\n\n");
  }
  // Legacy shape 2: <body?>\n\n<priorKeep>\n\n<reminders>\n\n<steer(+optional context)>
  if (typeof steerText === "string" && steerText) {
    const steerHead = TEXTS.steer(steerText);
    const at = keep.lastIndexOf("\n\n" + steerHead);
    if (at > 0) {
      const steerBlock = keep.slice(at + 2);
      if ((steerBlock === steerHead || steerBlock.startsWith(steerHead + "\n\n")) && content.endsWith("\n\n" + steerBlock)) {
        const priorKeep = keep.slice(0, at);
        const beforeSteer = content.slice(0, content.length - steerBlock.length - 2);
        const split = splitTrailingReminders(beforeSteer);
        if (split.trailing.length) {
          if (split.head === priorKeep) return split.trailing.join("\n\n");
          if (split.head.endsWith("\n\n" + priorKeep)) {
            return [split.head.slice(0, split.head.length - priorKeep.length - 2), ...split.trailing].filter(Boolean).join("\n\n");
          }
        }
      }
    }
  }
  return content;
}

/**
 * The older part of a chat as plain text, for the summary request. What you said (and the earlier
 * summary) is never dropped to make room; tool calls and results are shortened, and if it's still too
 * long the oldest steps go first. @param {Chat} chat @param {number} start @param {number} end @param {number} budget
 */
function transcriptOf(chat, start, end, budget) {
  /** @type {{text: string, yours: boolean, askIndex?: number}[]} */
  const parts = [];
  const short = (/** @type {string} */ text, /** @type {number} */ max) =>
    text.length > max ? text.slice(0, Math.floor(max * 0.8)) + "\n…(shortened)…\n" + text.slice(-Math.floor(max * 0.2)) : text;
  if (chat.compaction) parts.push({ text: `(Summary of what came before:)\n${chat.compaction.summary}`, yours: true });
  // Collect up to the 5 most recent valid answered/skipped clarification decisions in chronological order.
  /** @type {number[]} */
  const recentAskList = [];
  for (let i = Math.min(end, chat.messages.length) - 1; i >= start && recentAskList.length < MAX_CARDS; i--) {
    const m = chat.messages[i];
    if (m?.role === "tool" && validRecord(m.meta?.ask) && (m.meta.ask.status === "answered" || m.meta.ask.status === "skipped")) {
      recentAskList.push(i);
    }
  }
  recentAskList.reverse();
  const recentAskIndices = new Set(recentAskList);
  const sliced = chat.messages.slice(start, end);
  for (let offset = 0; offset < sliced.length; offset++) {
    const message = sliced[offset];
    if (message.role === "user") parts.push({ text: `Me: ${short(message.content, 6000)}`, yours: true });
    else if (message.role === "assistant") {
      if (message.content.trim()) parts.push({ text: `You: ${short(message.content.trim(), 3000)}`, yours: false });
      for (const call of message.tool_calls || []) {
        const fn = call.function || call;
        const label = labelOf(fn.name, argumentsOf(call));
        const head = label && label !== fn.name ? `${fn.name} (${label})` : fn.name;
        parts.push({ text: `You called ${head} ${short(fn.arguments, 600)}`, yours: false });
      }
    } else if (message.role === "tool") {
      if (validRecord(message.meta?.ask)) {
        const msgIdx = start + offset;
        const keepAsk = recentAskIndices.has(msgIdx);
        parts.push({ text: formatHistoryLine(message.meta.ask), yours: keepAsk, ...(keepAsk ? { askIndex: msgIdx } : {}) });
        if (message.meta?.keep) parts.push({ text: short(message.meta.keep, 4000), yours: true });
        continue;
      }
      const replaced = !!(message.meta?.superseded || message.meta?.writtenOver || (message.meta?.failed && message.meta?.stub));
      const keep = typeof message.meta?.keep === "string" && message.meta.keep.trim() ? message.meta.keep : "";
      // Strip only the actual attached `meta.keep` block (never arbitrary command output) before
      // shortening/discarding disposable tool output so notes and steers appear once at `yours: true`.
      const body = keep ? stripAttachedKeep(String(message.content || ""), keep, message.meta?.steer) : String(message.content || "");
      if (replaced || body) {
        parts.push({ text: `Result: ${replaced ? `(${message.meta.summary})` : short(body, 1500)}`, yours: false });
      }
      if (keep) parts.push({ text: short(keep, 4000), yours: true });
    }
  }
  let total = parts.reduce((sum, part) => sum + part.text.length + 2, 0);
  for (let index = 0; index < parts.length && total > budget; index++) {
    if (parts[index].yours) continue;
    total -= parts[index].text.length - 1;
    parts[index].text = "…";
  }
  let text = parts.filter((part, index) => part.text !== "…" || parts[index - 1]?.text !== "…").map((part) => part.text).join("\n\n");
  if (text.length > budget) {
    // Keep the prior compaction summary and reserve explicit room for up to the 5 latest verbatim
    // answered/skipped decisions before allocating remaining budget to the newest turns.
    const prior = chat.compaction && parts[0] ? short(parts[0].text, Math.floor(budget * 0.35)) : "";
    const hasPrior = !!(prior && text.startsWith(parts[0].text));
    const lead = "…(the earliest part is left out)…\n\n";
    let pinnedBlock = "";
    if (recentAskList.length) {
      const header = "(Recent clarification decisions:)\n";
      const lines = recentAskList.map((idx) => formatHistoryLine(chat.messages[idx].meta.ask));
      const reservedCap = Math.max(0, budget - (hasPrior ? prior.length + 2 : 0));
      /** @type {string[]} */
      const keptLines = [];
      let used = header.length;
      for (let j = lines.length - 1; j >= 0; j--) {
        const add = (keptLines.length ? 2 : 0) + lines[j].length;
        if (used + add <= reservedCap) {
          keptLines.unshift(lines[j]);
          used += add;
        }
      }
      if (keptLines.length) pinnedBlock = header + keptLines.join("\n\n");
    }
    const restParts = parts.filter((p, idx) => !(hasPrior && idx === 0) && p.askIndex === undefined);
    const restText = restParts.filter((part, index) => part.text !== "…" || restParts[index - 1]?.text !== "…").map((part) => part.text).join("\n\n");
    const prefixPieces = [hasPrior ? prior : "", pinnedBlock].filter(Boolean);
    const prefix = prefixPieces.join("\n\n");
    if (prefix) {
      const room = Math.max(0, budget - prefix.length - lead.length - 2);
      text = room > 0 && restText ? `${prefix}\n\n${lead}${restText.slice(-room)}` : prefix.slice(0, budget);
    } else {
      text = lead + restText.slice(-budget);
    }
  }
  return text;
}

/** @param {number} ms @param {AbortSignal} signal */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Cancelled()); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(undefined); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Max characters kept on pre-compaction tool messages (matches the UI's SHOWN_OUTPUT_CHARS ceiling). */
const COMPACTED_TOOL_KEEP_CHARS = 6_000;
/** Max characters kept on pre-compaction tool_call arguments (keeps path/query/label metadata without megabyte write bodies). */
const COMPACTED_ARG_KEEP_CHARS = 2_048;

/**
 * Cap unreachable tails of pre-compaction tool results, strip pre-compaction thought signatures, drop unreachable
 * Assist `meta.raw`/`meta.sent`, and slim oversized pre-compaction `tool_calls` arguments so multi-compaction chats
 * stay lean on disk. Messages at or after `chat.compaction.through` are never touched.
 * @param {any} chat
 */
function pruneCompacted(chat) {
  const cut = chat?.compaction?.through ?? 0;
  if (cut <= 0 || !Array.isArray(chat.messages)) return;
  const limit = Math.min(cut, chat.messages.length);
  for (let i = 0; i < limit; i++) {
    const m = chat.messages[i];
    if (!m) continue;
    if (m.meta && (m.meta.raw !== undefined || m.meta.sent !== undefined)) {
      delete m.meta.raw;
      delete m.meta.sent;
    }
    if (m.role === "tool" && m.meta?.name !== "delegate" && !m.meta?.ask && typeof m.content === "string" && m.content.length > COMPACTED_TOOL_KEEP_CHARS) {
      m.content = m.content.slice(0, COMPACTED_TOOL_KEEP_CHARS) + "\n…";
    } else if (m.role === "assistant") {
      if (Array.isArray(m.tool_calls) && m.tool_calls.some((/** @type {any} */ c) => c.extra_content !== undefined
        || (c?.function?.name !== ASK_TOOL_NAME && typeof c?.function?.arguments === "string" && c.function.arguments.length > COMPACTED_ARG_KEEP_CHARS))) {
        m.tool_calls = m.tool_calls.map((/** @type {any} */ c) => {
          let next = c;
          if (next.extra_content !== undefined) {
            const { extra_content: _sig, ...rest } = next;
            next = rest;
          }
          if (next?.function?.name !== ASK_TOOL_NAME && typeof next?.function?.arguments === "string" && next.function.arguments.length > COMPACTED_ARG_KEEP_CHARS) {
            const parsed = parseArguments(next.function.name, next.function.arguments, false).args || {};
            /** @type {Record<string, any>} */
            const slim = {};
            for (const key of ["path", "from", "to", "query", "glob", "name", "find", "base", "copy", "docs"]) {
              if (parsed[key] !== undefined) slim[key] = parsed[key];
            }
            if (next.function.name === "delegate") {
              slim.role = String(parsed.role || "").slice(0, 72);
              slim.mode = delegateMode(parsed);
              if (Array.isArray(parsed.paths)) slim.paths = parsed.paths.slice(0, 6).map((/** @type {any} */ p) => String(p).slice(0, 160));
            }
            next = { ...next, function: { ...next.function, arguments: JSON.stringify(slim) } };
          }
          return next;
        });
      }
    }
  }
}

module.exports = { Engine, allowsDelegation, allowsWorkerHistory, offersDelegation, offersAskUser, outbound, trim, removeTurn, laterMessages, parseArguments, labelOf, estimate, transcriptOf, cleanTitle, titleExcerpt, breakdown, repeatReads, supersedeReads, tokenReport,
  estimateMessages, EFFORT_LEVELS, effortOf, higherEffort, promptCachingOf, effectiveCacheDiscount, epochCacheSettings, CacheDiscount, discountShare, discountVerdict, systemDelta, pinnedPrefixOf, pruneCompacted,
  KEEP_RESULTS_TOKENS, TRIM_SLACK_TOKENS, DEFAULT_COMPACT_AT_TOKENS, CACHED_COMPACT_AT_TOKENS, DEFAULT_MAX_ROUNDS, CACHED_MAX_ROUNDS, ASSIST_TO_TOOL_TOKENS, CACHED_ASSIST_TO_TOOL_TOKENS,
  MAX_BATCH_RESULT_CHARS, CACHED_BATCH_RESULT_CHARS, MAX_RESULT_CHARS, CACHED_RESULT_CHARS, COLD_SESSION_TOKENS, COMPACTED_TOOL_KEEP_CHARS, IN_TASK_CEILING };
