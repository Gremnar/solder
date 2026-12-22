// @ts-check
"use strict";

// Memory exchanges are private to one running parent. Intercept them before
// normal chat persistence, including Assist's raw and partial reply copies.
const { MEMORY, MEMORY_TOOLS } = require("./prompt.js");
const MARK = "SOLDER_MEMORY|";

/** @param {string} text */
function visible(text) {
  const at = text.indexOf(MARK);
  if (at >= 0) return text.slice(0, at).trimEnd();
  // An interrupted stream may end in the middle of the marker.
  const tail = text.slice(text.lastIndexOf("\n") + 1);
  return tail && MARK.startsWith(tail) ? text.slice(0, -tail.length).trimEnd() : text;
}

// A gateway can return an operation even when none was offered. Only a
// final reserved line is control here. Leave ordinary prose and code alone.
/** @param {string} text */
function withoutControl(text) {
  const at = text.lastIndexOf(MARK);
  if (at < 0 || (at && text[at - 1] !== "\n")) return text;
  const line = text.slice(at + MARK.length).trimEnd();
  return /^[ \t]*\{[^\n]*$/.test(line) ? text.slice(0, at).trimEnd() : text;
}

/** Hold just a possible marker across streaming chunk boundaries. */
function stream() {
  let pending = "", hidden = false;
  return (/** @type {string} */ chunk) => {
    if (hidden) return "";
    if (!pending && !chunk.includes("S") && !chunk.endsWith("\n")) return chunk;
    const text = pending + chunk;
    if (text.includes(MARK)) { hidden = true; return visible(text); }
    let n = Math.min(text.length, MARK.length - 1);
    while (n && !MARK.startsWith(text.slice(-n))) n--;
    if (text[text.length - n - 1] === "\n") n++;
    pending = n ? text.slice(-n) : "";
    return text.slice(0, text.length - n);
  };
}

/** A strictly typed request. Never salvage a cut, example or mixed batch.
 * @param {any} reply @param {boolean} offered @param {boolean} nativeAllowed */
function extract(reply, offered, nativeAllowed) {
  const raw = String(reply.content || ""), calls = reply.calls || [];
  const native = calls.some((/** @type {any} */ c) => MEMORY_TOOLS.some(t => t.function.name === c.name));
  const at = raw.indexOf(MARK);
  if (!native && at < 0) return reply;
  if (!offered) {
    const content = withoutControl(raw);
    if (!native && content === raw) return reply;
    return { ...reply, content, calls: [], unoffered: true };
  }
  const content = visible(raw);
  const clean = { ...reply, content, calls: native ? [] : calls };
  if (!/^(?:stop|end_turn|stop_sequence|eos_token|eos|completed|complete|end_of_sequence|tool_calls?|function_call|tool_use)$/i.test(reply.finishReason || "stop")) return clean;
  const single = native && nativeAllowed && calls.length === 1 && at < 0;
  if (!native && calls.length) return clean;
  let operation;
  try {
    const line = single ? calls[0].arguments : raw.slice(at + MARK.length).trimEnd();
    if (typeof line !== "string" || line.length > 1600 || (!single &&
        (native || (at !== 0 && raw[at - 1] !== "\n") || /[\r\n]/.test(line)))) throw new Error();
    const input = JSON.parse(line);
    if (!input || typeof input !== "object" || Array.isArray(input) || line.includes(MARK)) throw new Error();
    const name = single ? calls[0].name : input.tool;
    if (!single) delete input.tool;
    const schema = MEMORY_TOOLS.find(t => t.function.name === name)?.function.parameters;
    if (!schema || schema.required.some(k => !Object.hasOwn(input, k))) throw new Error();
    for (const [k, v] of Object.entries(input)) {
      if (!Object.hasOwn(schema.properties, k)) throw new Error();
      if ((v === null || v === "") && k !== "scope" && !schema.required.includes(k)) { delete input[k]; continue; }
      if (k === "offset" ? !Number.isSafeInteger(v) || Number(v) < 0 :
        typeof v !== "string" || !v.trim() || v.length > 320 || /[\r\n]/.test(v)) throw new Error();
    }
    if (input.scope !== undefined && !["project", "personal"].includes(input.scope)) throw new Error();
    operation = { name, input, call: single ? calls[0] : null };
  } catch { /* return a safe, actionable result */ }
  // A final answer can piggyback a commit only. No implicit call from prose.
  if (!native && content.trim()) return { ...clean, proposal: operation?.name === "memory_commit" ? operation.input : null };
  return { ...clean, content: "", memoryStep: operation || { problem: MEMORY.invalid } };
}

/** Ephemeral native pair. Preserve provider signatures verbatim. Never
 * append this pair to chat.messages or send it on another lane.
 * @param {any[]} messages @param {any} call @param {string} result */
function exchange(messages, call, result) {
  let id = call.id || "memory";
  if (messages.some(m => m.tool_calls?.some((/** @type {any} */ c) => c.id === id))) id = require("node:crypto").randomUUID();
  messages.push({ role: "assistant", content: "", tool_calls: [{ id, type: "function",
    function: { name: call.name, arguments: call.arguments }, ...(call.extra ? { extra_content: call.extra } : {}) }] },
  { role: "tool", tool_call_id: id, content: result });
}

module.exports = { extract, stream, visible, withoutControl, exchange };
