// @ts-check
"use strict";
/**
 * MCP stage 1: one call's life (plan B3.2 engine rules, B3.5, B3.7–B3.9). What's recorded about MCP calls lives on
 * the task's first message, and recovery after a stop or a reload goes through one function. Nothing here talks to a
 * server: a transport is handed in (none is registered in stage 1).
 *
 * No vscode here: tested under plain node. Nothing here requires store.js or engine.js (the store recovers through it).
 */
const crypto = require("node:crypto");
const { MCP, TEXTS } = require("./prompt.js");
const { decodeWrapper } = require("./mcp-json.js");

/** The wrappers a request offers: none, or mcp_tools and mcp_call (3, with mcp_query, comes later). */
const WRAPPERS = Object.freeze(["mcp_tools", "mcp_call"]);
/** An attempt's states: sending, then one final state; unsent may be replaced by a new attempt with the same key. */
const STATES = Object.freeze(["sending", "unsent", "possibly", "error", "withheld", "done"]);
const FINAL = new Set(["possibly", "error", "withheld", "done"]);
/** What the Edit and delete-turn warning is for: an outcome unknown, or an error the server reported. */
const RISKY = new Set(["sending", "possibly", "error", "withheld"]);
const MAX_ATTEMPTS = 128;
/** Output to the model, framing included (plan C6). */
const MAX_OUTPUT_CHARS = 16_000;
/** The ownership guard's conditions, in the order they're checked (plan B3.5). */
const GUARD_CODES = Object.freeze(["run", "stop", "steer", "task", "model", "gateway", "context", "policy", "profile", "session", "ticket", "catalogue", "manager"]);

/**
 * Where the current task started: the latest message you typed, as the engine's taskStart tells it (a "carry on"
 * belongs to the task before). @param {any} chat
 */
function taskStart(chat) {
  for (let index = chat.messages.length - 1; index >= 0; index--) {
    if (chat.messages[index].role === "user" && !chat.messages[index].meta?.resume) return index;
  }
  return 0;
}

/** The model a chat uses, as the engine's modelOf tells it: its own, unless the organisation enforces one. @param {any} chat @param {any} settings */
function modelOf(chat, settings) {
  return settings.modelLocked ? settings.model : chat.model || settings.model;
}

/** The names a request with this offer gives the model. @param {number} offered */
function offeredNames(offered) {
  return offered === 3 ? [...WRAPPERS, "mcp_query"] : offered === 2 ? [...WRAPPERS] : [];
}

// ================================================================ durable records (B3.8)

/** @param {any} attempt */
function validAttempt(attempt) {
  return !!attempt && typeof attempt === "object" && !Array.isArray(attempt) && typeof attempt.call === "string"
    && STATES.includes(attempt.state) && Number.isFinite(attempt.at) && (attempt.reason === undefined || typeof attempt.reason === "string");
}

/**
 * The task's first message and its MCP record. A record Solder can't read (another version, a damaged one) closes MCP
 * for the task rather than being taken as none. @param {any} chat
 * @returns {{marker: any, record: any, readable: boolean}}
 */
function recordOf(chat) {
  const marker = Array.isArray(chat?.messages) && chat.messages.length ? chat.messages[taskStart(chat)] : null;
  if (!marker || marker.role !== "user") return { marker: null, record: null, readable: false };
  const record = marker.meta?.mcp;
  if (record === undefined) return { marker, record: null, readable: true };
  const attempts = record?.attempts;
  const readable = !!record && typeof record === "object" && !Array.isArray(record) && record.v === 1
    && (record.declined === undefined || record.declined === true)
    && (attempts === undefined || (!!attempts && typeof attempts === "object" && !Array.isArray(attempts) && Object.values(attempts).every(validAttempt)));
  return { marker, record: readable ? record : null, readable };
}

/** Why an mcp_call can't be made in this task ("" when it can): declined, or a record that can't be read. @param {any} chat */
function taskRefusal(chat) {
  const { record, readable } = recordOf(chat);
  if (!readable) return MCP.unavailable;
  if (record?.declined) return MCP.closed;
  return "";
}

/** The attempt for this call key in the task, or null. @param {any} chat @param {string} key */
function attemptOf(chat, key) {
  const attempt = recordOf(chat).record?.attempts?.[key];
  return attempt ?? null;
}

/** Whether this exact call was already made in the task (anything but an unsent attempt). @param {any} chat @param {string} key */
function duplicateOf(chat, key) {
  const attempt = attemptOf(chat, key);
  return !!attempt && attempt.state !== "unsent";
}

/** The attempt answering this tool call, by its ID: {key, attempt} or null. @param {any} chat @param {string} callId */
function attemptByCall(chat, callId) {
  const attempts = recordOf(chat).record?.attempts;
  if (!attempts) return null;
  for (const [key, attempt] of Object.entries(attempts)) if (attempt.call === callId) return { key, attempt };
  return null;
}

/** The record with one change, written as a new object (the old one may be shared). @param {any} marker @param {(record: any) => void} change */
function rewrite(marker, change) {
  const old = marker.meta?.mcp;
  const record = { v: 1, ...(old?.declined ? { declined: true } : {}), ...(old?.attempts ? { attempts: { ...old.attempts } } : {}) };
  change(record);
  marker.meta = { ...marker.meta, mcp: record };
}

/**
 * Start an attempt (state sending) for this key: false, writing nothing, when the task is closed, the call is a
 * duplicate or the task has had 128 attempts. @param {any} chat @param {string} key @param {string} callId @param {number} at
 */
function beginAttempt(chat, key, callId, at) {
  const { marker, record, readable } = recordOf(chat);
  if (!marker || !readable || record?.declined) return false;
  const attempts = record?.attempts ?? {};
  const prior = attempts[key];
  if (prior && prior.state !== "unsent") return false;
  if (!prior && Object.keys(attempts).length >= MAX_ATTEMPTS) return false;
  rewrite(marker, (next) => { next.attempts = { ...next.attempts, [key]: { call: callId, state: "sending", at } }; });
  return true;
}

/** Whether the task has room for another attempt with a new key. @param {any} chat @param {string} key */
function roomFor(chat, key) {
  const attempts = recordOf(chat).record?.attempts ?? {};
  return Object.hasOwn(attempts, key) || Object.keys(attempts).length < MAX_ATTEMPTS;
}

/**
 * Move an attempt from sending to a final state or unsent (with its reason: an unsent reason's name, or a withheld
 * kind). A final state is never overwritten. @param {any} chat @param {string} key @param {string} state @param {string} [reason]
 */
function finishAttempt(chat, key, state, reason) {
  const { marker, record } = recordOf(chat);
  const prior = record?.attempts?.[key];
  if (!prior || prior.state !== "sending" || !(FINAL.has(state) || state === "unsent")) return false;
  rewrite(marker, (next) => { next.attempts[key] = { ...prior, state, ...(reason ? { reason } : {}) }; });
  return true;
}

/**
 * The task's record as it is now, to put back when what changed it couldn't be saved: a marker that wasn't written
 * (before a durable marker there's no attempt, only the result: plan B3.8), an outcome or a Skip whose save failed.
 * Records are copy-on-write, so the object kept is the one that was there. @param {any} chat
 * @returns {{marker: any, had: boolean, record: any}}
 */
function recordSnapshot(chat) {
  const { marker } = recordOf(chat);
  return { marker, had: !!marker?.meta && typeof marker.meta === "object" && Object.hasOwn(marker.meta, "mcp"), record: marker?.meta?.mcp };
}

/** Put a task's record back as recordSnapshot found it (a meta that held only the record goes too). @param {{marker: any, had: boolean, record: any}} snapshot */
function restoreRecord({ marker, had, record }) {
  if (!marker) return;
  if (had) { marker.meta = { ...marker.meta, mcp: record }; return; }
  if (!marker.meta || typeof marker.meta !== "object" || !Object.hasOwn(marker.meta, "mcp")) return;
  const { mcp: _mcp, ...meta } = marker.meta;
  if (Object.keys(meta).length) marker.meta = meta; else delete marker.meta;
}

/** Skip: the task's MCP calls are closed (its only Skip field). @param {any} chat */
function declineTask(chat) {
  const { marker, readable } = recordOf(chat);
  if (!marker || !readable) return false;
  rewrite(marker, (next) => { next.declined = true; });
  return true;
}

// ================================================================ what the model is told, and the user sees

/** A step's label, from the wrapper's own checked names. @param {string} name @param {any} args */
function mcpLabel(name, args) {
  const server = typeof args?.server === "string" ? args.server : "";
  const tool = typeof args?.name === "string" ? args.name : "";
  if (name === "mcp_tools") return server && tool ? `MCP · schema: ${tool} (${server})` : "MCP · list tools";
  return server && tool ? `MCP · ${tool} on ${server}` : "MCP · call";
}

/** A wrapper call's label from its raw arguments, read strictly (a generic one when they don't read). @param {any} call */
function labelOfCall(call) {
  const name = call?.function?.name;
  const decoded = decodeWrapper(name, call?.function?.arguments, {});
  return mcpLabel(name, decoded.ok ? decoded.args : null);
}

/**
 * The result for a call that got this far: what the model is told and what the user sees.
 * @param {string} state refused, declined, unsent, possibly, error, withheld or done
 * @param {{text?: string, reason?: string, kind?: string, content?: string, label?: string}} [more]
 * @returns {{output: string, summary: string, failed: boolean}}
 */
function stateResult(state, more = {}) {
  switch (state) {
    case "refused": return { output: String(more.text), summary: "MCP call not run · " + String(more.text), failed: true };
    case "declined": return { output: MCP.declined, summary: "MCP call skipped", failed: true };
    case "unsent": {
      const reason = MCP.reasons[/** @type {keyof typeof MCP.reasons} */ (more.reason)] ?? MCP.reasons.stopped;
      return { output: MCP.unsent(reason), summary: "MCP call not sent · " + reason, failed: true };
    }
    case "possibly": return { output: MCP.possibly, summary: "MCP call: outcome unknown", failed: true };
    case "error": return { output: MCP.error, summary: "MCP tool reported an error", failed: true };
    case "withheld": {
      const text = MCP.withheld[/** @type {keyof typeof MCP.withheld} */ (more.kind)] ?? MCP.withheld.present;
      return { output: text, summary: "MCP call succeeded · result withheld", failed: true };
    }
    case "done": return { output: typeof more.content === "string" ? framed(more.content) : MCP.succeeded, summary: more.label || "MCP call", failed: false };
    default: return { output: MCP.possibly, summary: "MCP call: outcome unknown", failed: true };
  }
}

/**
 * A success's text as the model gets it: the content between a begin and an end line that carry a random tag, so
 * the content can't close its own frame and pass what follows for Solder's notes. The tag is always 16 characters,
 * so the frame's length doesn't vary. @param {string} content
 */
function framed(content) {
  const tag = crypto.randomBytes(8).toString("hex");
  return `${MCP.succeeded}\n${MCP.begins(tag)}\n${content}\n${MCP.ends(tag)}`;
}

/**
 * What an unanswered wrapper call in the latest reply becomes, for every path (plan B3.9): reload, the engine's
 * settle and the Resume note. mcp_tools is local: today's not-run text. An mcp_call with an attempt still sending is
 * an unknown outcome, and the attempt is set to possibly (saved with the next save). With no attempt, nothing was
 * approved or recorded. A task record Solder can't read (a damaged entry, another version) is evidence it can't
 * weigh, so the outcome is unknown: the record is left as it is, and taskRefusal keeps the task closed for MCP.
 * @param {any} chat @param {any} call
 * @returns {{state: string, output: string, summary: string, key?: string}}
 */
function recoverMcpCall(chat, call) {
  const name = call?.function?.name;
  if (name !== "mcp_call") return { state: "stopped", output: TEXTS.notRunStopped, summary: "Not run: " + labelOfCall(call) };
  const { marker, readable } = recordOf(chat);
  if (marker && !readable) {
    const result = stateResult("possibly");
    return { state: "possibly", output: result.output, summary: result.summary };
  }
  const found = attemptByCall(chat, call?.id);
  if (!found) return { state: "notSent", output: MCP.notSent, summary: "MCP call not sent" };
  const { key } = found;
  if (found.attempt.state === "sending") finishAttempt(chat, key, "possibly");
  const attempt = /** @type {any} */ (attemptOf(chat, key));
  const result = stateResult(attempt.state, { reason: attempt.reason, kind: attempt.reason, label: labelOfCall(call) });
  return { state: attempt.state, output: result.output, summary: result.summary, key };
}

/**
 * The meta a recovered result carries, for every path alike: its attempt's key and state (or the state alone, when
 * there's no record to name it in), so Resume, Edit and Delete see what became of it. @param {{state: string, key?: string}} recovered
 */
function recoveredMeta(recovered) {
  if (recovered.key) return { mcp: { key: recovered.key, state: recovered.state } };
  if (STATES.includes(recovered.state)) return { mcp: { state: recovered.state } };
  return {};
}

/** Whether a Resume note gains MCP's clause: the stopped reply's results hold an unknown outcome or a reported error. @param {any} chat */
function resumeNeedsClause(chat) {
  const last = chat.messages.findLastIndex((/** @type {any} */ m) => m.role === "assistant");
  if (last < 0) return false;
  return chat.messages.slice(last + 1).some((/** @type {any} */ m) => m.role === "tool" && ["possibly", "error", "withheld"].includes(m.meta?.mcp?.state));
}

/**
 * Whether removing your message at `index` (with its turn, or with everything after it: Edit) takes out an MCP call
 * whose outcome is unknown or that reported an error, so the user is asked first. @param {any} chat @param {number} index @param {boolean} [rest]
 */
function riskyRemoval(chat, index, rest = false) {
  let end = chat.messages.length;
  if (!rest) {
    for (let at = index + 1; at < chat.messages.length; at++) {
      if (chat.messages[at].role === "user" && !chat.messages[at].meta?.resume) { end = at; break; }
    }
  }
  return chat.messages.slice(index, end).some((/** @type {any} */ m) =>
    (m.role === "tool" && RISKY.has(m.meta?.mcp?.state))
    || (m.role === "user" && m.meta?.mcp?.attempts && typeof m.meta.mcp.attempts === "object"
      && Object.values(m.meta.mcp.attempts).some((/** @type {any} */ a) => RISKY.has(a?.state))));
}

// ================================================================ the whole reply, before the batch save (B3.2)

/**
 * The engine's rules for a reply that holds a wrapper this request offered, checked before the batch save and before
 * any look-ahead. Each wrapper gets a refusal or its strictly decoded arguments; `separate` refuses the whole reply
 * (mcp_call wasn't alone: nothing in it runs); `scrub` names the calls whose saved arguments must be `{}` because they
 * held a secret this window knows. null when the reply holds no offered wrapper (today's handling, unknown tool).
 * @param {any[]} calls the reply's calls as the gateway gave them (with nonText)
 * @param {{offered: number, cutOff: boolean, damaged: boolean, known: (name: string) => boolean,
 *   unparsable: (call: any) => boolean, secrets?: string[]}} options
 * @returns {null | {separate: boolean, steps: (null | {refusal?: string, decoded?: any, withheld?: boolean})[], scrub: Set<number>}}
 */
function planBatch(calls, { offered, cutOff, damaged, known, unparsable, secrets = [] }) {
  const names = offeredNames(offered);
  const isWrapper = (/** @type {any} */ call) => names.includes(call?.name);
  if (!calls.some(isWrapper)) return null;
  // Each wrapper is read once, by the strict tokenizer with its size and depth limits; its syntax result stands in
  // for the generic "is this JSON" check the other calls get (empty text is read as none, as there).
  const decodedAll = calls.map((call) => isWrapper(call) ? decodeWrapper(call.name, call.arguments, { nonText: !!call.nonText }) : null);
  const unreadable = (/** @type {any} */ call, /** @type {number} */ index) => {
    const decoded = decodedAll[index];
    if (!decoded) return unparsable(call);
    if (typeof call.arguments !== "string") return true;
    return !!call.arguments.trim() && !decoded.ok && decoded.code === "syntax";
  };
  const separate = calls.length > 1 && calls.some((call) => call?.name === "mcp_call");
  const broken = damaged || calls.some((call, index) => call?.nonText || !(isWrapper(call) || known(call?.name)) || unreadable(call, index));
  /** @type {Set<number>} */
  const scrub = new Set();
  const steps = calls.map((call, index) => {
    if (!isWrapper(call)) return null;
    const decoded = /** @type {any} */ (decodedAll[index]);
    // A known secret first, before any other refusal: whatever else is wrong with the wrapper, its text is never
    // saved or sent on (plan B3.2). Its raw text, read loosely for escapes too, and what it decoded to, if it did.
    if (holdsSecret([call.arguments, ...(decoded.ok ? [decoded.body, ...Object.values(decoded.args)] : [])], secrets)) {
      scrub.add(index);
      return { refusal: MCP.withheld.credential, withheld: true };
    }
    if (cutOff) return { refusal: TEXTS.interrupted };
    if (broken) return { refusal: call.nonText ? MCP.objectForm : MCP.damaged };
    if (separate) return { refusal: MCP.separate };
    if (!decoded.ok) return { refusal: decoded.problem };
    return { decoded };
  });
  return { separate, steps, scrub };
}

/** JSON's escapes read loosely (\uXXXX and the one-character ones), so an escaped value is found in text that isn't JSON. @param {string} text */
function unescapedLoosely(text) {
  /** @type {Record<string, string>} */
  const simple = { "\"": "\"", "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  return text.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_, escape) => escape.length > 1 ? String.fromCharCode(parseInt(escape.slice(1), 16)) : simple[escape]);
}

/**
 * Whether any text holds a known secret: as it is, JSON-escaped, or behind escapes read loosely (text that didn't
 * decode still counts). One under 4 characters counts only as a quoted JSON string, as Alloy's does, so a server's
 * one-character session ID can't block other calls. Known values only. @param {unknown[]} texts @param {unknown[]} secrets
 */
function holdsSecret(texts, secrets) {
  const values = secrets.filter((secret) => typeof secret === "string" && secret.length > 0);
  if (!values.length) return false;
  const forms = values.flatMap((secret) => secret.length < 4 ? [JSON.stringify(secret)] : [secret, JSON.stringify(secret).slice(1, -1)]);
  return texts.some((text) => typeof text === "string" && [text, unescapedLoosely(text)].some((read) => forms.some((form) => read.includes(form))));
}

// ================================================================ the ownership guard (B3.5)

/** A call that wasn't sent, and why (MCP.reasons' name). */
class Unsent extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super("The MCP call wasn't sent.");
    this.name = "Unsent";
    this.reason = reason;
  }
}

/**
 * The first guard condition that doesn't hold, or null. Each condition is a synchronous function that must return
 * exactly true: a missing one, one that throws or one that returns anything else (a promise) fails. G0 skips the
 * ticket (there's none yet). @param {"G0" | "G1" | "G2" | "G3" | "G4"} phase @param {Record<string, (phase: string) => unknown>} conditions
 * @returns {string | null}
 */
function guard(phase, conditions) {
  for (const code of GUARD_CODES) {
    if (phase === "G0" && code === "ticket") continue;
    const check = conditions[code];
    let ok = false;
    try { ok = typeof check === "function" && check(phase) === true; } catch { ok = false; }
    if (!ok) return code;
  }
  return null;
}

/** The unsent reason a failed guard condition gives. @param {string} code */
function reasonOf(code) {
  if (code === "stop" || code === "run" || code === "manager") return "stopped";
  if (code === "steer") return "steered";
  return "changed";
}

// ================================================================ one call, after its Run once (B3.7 steps 3–10)

/**
 * A transport's answer to tools/call, checked whole. Stage 1 knows a minimal shape (stage 2's client makes it):
 * {kind: "result", isError, text} or {kind: "rpc-error"}. A JSON-RPC error is an unknown outcome, as in Alloy; only
 * isError on a valid result is a reported error; a success whose text can't be shown within the output limit is
 * withheld, and so is one that echoes a secret this window knows (kind echo: the model is told it couldn't be shown).
 * Anything else is an unknown outcome. @param {any} raw @param {unknown[]} [secrets]
 * @returns {{state: "done", content: string} | {state: "error"} | {state: "possibly"} | {state: "withheld", kind: "present" | "echo"}}
 */
function validateResult(raw, secrets = []) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { state: "possibly" };
  if (raw.kind === "rpc-error") return { state: "possibly" };
  if (raw.kind !== "result" || typeof raw.isError !== "boolean") return { state: "possibly" };
  if (raw.isError) return { state: "error" };
  if (typeof raw.text !== "string") return { state: "possibly" };
  if (framed(raw.text).length > MAX_OUTPUT_CHARS || /\0/.test(raw.text)) return { state: "withheld", kind: "present" };
  // A clipped result carries its whole text too: a secret the clip cut in half is found there.
  if (holdsSecret([raw.text, typeof raw.whole === "string" ? raw.whole : ""], secrets)) return { state: "withheld", kind: "echo" };
  return { state: "done", content: raw.text };
}

/**
 * One approved call, from the click to its outcome: G1, the policy read again, the tool list again, the policy again,
 * the attempt marker, then the transport (G3 inside it, then the handoff, then the bytes), the answer checked whole,
 * and G4 before it's published. Every wait is followed by G2. Before the handoff, any stop or failure is unsent;
 * after it, anything short of a validated success is an unknown outcome. The answer is checked against the secrets
 * this window knows before G4, so an echo is never published. Never throws.
 * @param {{ticket: {tool: string, body: string}, guard: (phase: any) => string | null, refreshPolicy: () => Promise<void>,
 *   relist: (op: any) => Promise<boolean>, saveMarker: () => Promise<void>, transport: any, session: any,
 *   signal: AbortSignal, clock: () => number, callMs?: number, secrets?: () => unknown[]}} deps
 * @returns {Promise<{state: string, reason?: string, kind?: string, content?: string, marked: boolean}>}
 */
async function runCall({ ticket, guard: check, refreshPolicy, relist, saveMarker, transport, session, signal, clock, callMs = 90_000, secrets }) {
  let marked = false;
  const unsent = (/** @type {string} */ reason) => ({ state: "unsent", reason, marked });
  const failing = (/** @type {any} */ phase) => {
    const code = check(phase);
    return code ? reasonOf(code) : "";
  };
  /** After a wait that failed: the guard's reason if it fails now, else this one. @param {any} error @param {string} fallback */
  const afterFailure = (error, fallback) => error instanceof Unsent ? error.reason : failing("G2") || (signal.aborted ? "stopped" : fallback);
  let why = failing("G1");
  if (why) return unsent(why);
  const op = {
    signal,
    deadline: clock() + callMs,
    sendGuard() { const code = check("G2"); if (code) throw new Unsent(reasonOf(code)); },
  };
  try { await refreshPolicy(); } catch (error) { return unsent(afterFailure(error, "changed")); }
  if ((why = failing("G2"))) return unsent(why);
  try {
    if (!(await relist(op))) return unsent(failing("G2") || "changed");
  } catch (error) { return unsent(afterFailure(error, "connection")); }
  if ((why = failing("G2"))) return unsent(why);
  try { await refreshPolicy(); } catch (error) { return unsent(afterFailure(error, "changed")); }
  if ((why = failing("G2"))) return unsent(why);
  // A marker that wasn't written: unrecorded, unless the reason is that the approved context changed meanwhile.
  try { await saveMarker(); } catch (error) { return unsent(afterFailure(error, "unrecorded")); }
  marked = true;
  if ((why = failing("G2"))) return unsent(why);
  let handed = false;
  const callOp = {
    ...op,
    finalGuard() { const code = check("G3"); if (code) throw new Unsent(reasonOf(code)); },
    // G3 again, here: a transport that forgot finalGuard still can't mark a handoff the guard refuses. Synchronous,
    // just before the write, so nothing can change between this check and the bytes.
    handedOff() { callOp.finalGuard(); handed = true; },
  };
  let raw;
  try { raw = await transport.call(session, ticket.tool, ticket.body, callOp); }
  catch (error) {
    if (handed) return { state: "possibly", marked };
    return unsent(error instanceof Unsent ? error.reason : signal.aborted ? "stopped" : "connection");
  }
  // A transport that answers without saying it handed the bytes over may have sent them.
  if (!handed) return { state: "possibly", marked };
  // Secrets that can't be listed can't be ruled out: a success is withheld.
  /** @type {unknown[] | null} */
  let known = [];
  try { known = secrets ? Array.from(secrets()) : []; } catch { known = null; }
  const checked = validateResult(raw, known ?? []);
  const outcome = !known && checked.state === "done" ? { state: "withheld", kind: "echo" } : checked;
  if (check("G4")) {
    return outcome.state === "done" || outcome.state === "withheld" ? { state: "withheld", kind: "changed", marked } : { state: "possibly", marked };
  }
  return { ...outcome, marked };
}

module.exports = {
  WRAPPERS, STATES, MAX_ATTEMPTS, MAX_OUTPUT_CHARS, GUARD_CODES, Unsent,
  taskStart, modelOf, offeredNames, recordOf, taskRefusal, attemptOf, duplicateOf, attemptByCall, beginAttempt, roomFor,
  finishAttempt, declineTask, recordSnapshot, restoreRecord, mcpLabel, labelOfCall, stateResult, recoverMcpCall, recoveredMeta, resumeNeedsClause, riskyRemoval,
  planBatch, holdsSecret, guard, reasonOf, validateResult, runCall,
};
