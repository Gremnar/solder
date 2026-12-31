// @ts-check
"use strict";
/**
 * Pure validation, normalization, wire formatting, and history record helpers for
 * mid-loop clarification question cards (`ask_user`), matching Alloy 3.2.29 parity.
 * No `vscode` or filesystem imports: tested directly under Node.
 */

const ASK_TOOL_NAME = "ask_user";
const MAX_CARDS = 5;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
const MAX_QUESTION_CHARS = 500;
const MAX_OPTION_CHARS = 100;
const MAX_TEXT_CHARS = 2000;

const ALLOWED_KEYS = new Set(["question", "mode", "options", "recommended"]);
const VALID_MODES = new Set(["single", "multiple"]);
const VALID_STATUSES = new Set(["answered", "skipped", "cancelled", "interrupted"]);

const TOOL_DESCRIPTION = "Ask only for a material choice context cannot resolve. Use safe defaults for minor choices. Send 1-5 ask_user calls together without other tools for sequential cards. Skip gives no consent. Never request secrets or replace required security or write approvals.";

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["question"],
  properties: {
    question: { type: "string", minLength: 1, maxLength: MAX_QUESTION_CHARS, description: "One blocking question." },
    mode: { type: "string", enum: ["single", "multiple"], description: "Selection mode. Defaults to single." },
    options: {
      type: "array",
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      items: { type: "string", minLength: 1, maxLength: MAX_OPTION_CHARS },
      description: "Distinct labels. Omit for text only.",
    },
    recommended: { type: "integer", minimum: 0, maximum: MAX_OPTIONS - 1, description: "Suggested option index, starting at zero." },
  },
};

const TOOL_DEF = {
  type: "function",
  function: {
    name: ASK_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: SCHEMA,
  },
};

/**
 * Count Unicode codepoints in `value`, or return -1 if `value` is not a string or contains an unpaired UTF-16 surrogate.
 * @param {unknown} value
 * @returns {number}
 */
function codepointLength(value) {
  if (typeof value !== "string") return -1;
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return -1;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return -1;
    }
    count++;
  }
  return count;
}

/**
 * Validate that `value` is a string with no unpaired UTF-16 surrogates (`0xD800..0xDFFF`)
 * and at most `limit` Unicode codepoints.
 * @param {unknown} value @param {number} limit
 * @returns {boolean}
 */
function validText(value, limit) {
  const count = codepointLength(value);
  return count >= 0 && count <= limit;
}

/**
 * Strict integer check (rejects booleans, strings, floats, NaN, Infinity).
 * @param {unknown} value
 * @returns {value is number}
 */
function isStrictInteger(value) {
  return typeof value === "number" && Number.isInteger(value);
}

/**
 * @typedef {{question: string, mode: "single" | "multiple", options: string[], recommended?: number}} NormalizedQuestion
 * @typedef {{status: "answered", selected: number[], text: string} | {status: "skipped" | "cancelled" | "interrupted"}} AskResult
 * @typedef {NormalizedQuestion & {index?: number, total?: number, status: "answered" | "skipped" | "cancelled" | "interrupted", selected?: number[], text?: string}} AskRecord
 */

/**
 * Validate and normalize raw `ask_user` tool arguments.
 * Returns normalized question object, or `null` if invalid.
 * @param {unknown} args
 * @returns {NormalizedQuestion | null}
 */
function normalizeQuestion(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const obj = /** @type {Record<string, unknown>} */ (args);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }

  if (typeof obj.question !== "string" || !validText(obj.question, Infinity)) return null;
  const question = obj.question.trim();
  if (!question || !validText(question, MAX_QUESTION_CHARS)) return null;

  let mode = /** @type {"single" | "multiple"} */ ("single");
  if (obj.mode !== undefined) {
    if (typeof obj.mode !== "string" || !VALID_MODES.has(obj.mode)) return null;
    mode = /** @type {"single" | "multiple"} */ (obj.mode);
  }

  /** @type {string[]} */
  const options = [];
  if (obj.options === undefined) {
    if (mode !== "single" || obj.recommended !== undefined) return null;
  } else {
    if (!Array.isArray(obj.options)) return null;
    if (obj.options.length < MIN_OPTIONS || obj.options.length > MAX_OPTIONS) return null;
    const seen = new Set();
    for (const rawOpt of obj.options) {
      if (typeof rawOpt !== "string" || !validText(rawOpt, Infinity)) return null;
      const opt = rawOpt.trim();
      if (!opt || !validText(opt, MAX_OPTION_CHARS)) return null;
      const folded = opt.replace(/\s+/g, " ").toLowerCase();
      if (seen.has(folded)) return null;
      seen.add(folded);
      options.push(opt);
    }
  }

  /** @type {number | undefined} */
  let recommended;
  if (obj.recommended !== undefined) {
    if (!options.length) return null;
    if (!isStrictInteger(obj.recommended)) return null;
    if (obj.recommended < 0 || obj.recommended >= options.length) return null;
    recommended = obj.recommended;
  }

  return recommended !== undefined
    ? { question, mode, options, recommended }
    : { question, mode, options };
}

/**
 * Deterministic canonical key for per-turn duplicate-skip suppression.
 * @param {NormalizedQuestion} normalized
 * @returns {string}
 */
function canonicalKey(normalized) {
  return JSON.stringify({
    question: normalized.question,
    mode: normalized.mode,
    options: normalized.options,
    recommended: normalized.recommended ?? null,
  });
}

/**
 * Validate a user's submission against a normalized question card.
 * @param {{mode?: string, options?: string[]}} card
 * @param {unknown} decision
 * @param {unknown} selected
 * @param {unknown} text
 * @returns {{ok: true, result: {status: "answered", selected: number[], text: string} | {status: "skipped"}} | {ok: false, error: string}}
 */
function validateAnswer(card, decision, selected, text) {
  if (decision !== "answer" && decision !== "skip") {
    return { ok: false, error: "Invalid decision." };
  }
  if (!Array.isArray(selected)) {
    return { ok: false, error: "Selected options must be a list." };
  }
  if (typeof text !== "string") {
    return { ok: false, error: "Answer text must be a string." };
  }
  if (!validText(text, MAX_TEXT_CHARS)) {
    return { ok: false, error: `Answer text must be valid Unicode and at most ${MAX_TEXT_CHARS.toLocaleString("en-US")} characters.` };
  }

  if (decision === "skip") {
    if (selected.length !== 0 || text !== "") {
      return { ok: false, error: "Skip cannot include selections or text." };
    }
    return { ok: true, result: { status: "skipped" } };
  }

  const options = Array.isArray(card?.options) ? card.options : [];
  const mode = card?.mode === "multiple" ? "multiple" : "single";
  const maxSelected = mode === "multiple" ? MAX_OPTIONS : 1;
  if (selected.length > maxSelected) {
    return { ok: false, error: mode === "single" ? "Select at most one option." : `Select at most ${MAX_OPTIONS} options.` };
  }

  const seen = new Set();
  /** @type {number[]} */
  const indices = [];
  for (const idx of selected) {
    if (!isStrictInteger(idx) || idx < 0 || idx >= options.length) {
      return { ok: false, error: "Invalid option selection." };
    }
    if (seen.has(idx)) {
      return { ok: false, error: "Duplicate option selection." };
    }
    seen.add(idx);
    indices.push(idx);
  }

  if (indices.length === 0 && text.trim().length === 0) {
    return { ok: false, error: "Choose an option or enter an answer." };
  }

  indices.sort((a, b) => a - b);
  return { ok: true, result: { status: "answered", selected: indices, text } };
}

/**
 * Format an answered or skipped result for the model-facing `role: "tool"` wire message.
 * @param {{options?: string[]}} card
 * @param {{status: "answered", selected: number[], text: string} | {status: "skipped"}} result
 * @returns {string}
 */
function formatToolOutput(card, result) {
  if (result.status === "skipped") {
    return JSON.stringify({ status: "skipped" });
  }
  const options = Array.isArray(card?.options) ? card.options : [];
  const selected = (result.selected || []).map((i) => options[i]);
  return JSON.stringify({ status: "answered", selected, text: result.text ?? "" });
}

/**
 * Build a persisted `meta.ask` record for transcript rendering, reload, fork, and compaction.
 * Includes `index` and `total` only when `total > 1`.
 * @param {NormalizedQuestion} normalized
 * @param {number} index 1-based card index
 * @param {number} total total valid cards in the batch
 * @param {AskResult} result
 * @returns {AskRecord}
 */
function buildRecord(normalized, index, total, result) {
  /** @type {AskRecord} */
  const record = {
    question: normalized.question,
    mode: normalized.mode,
    options: [...normalized.options],
    ...(normalized.recommended !== undefined ? { recommended: normalized.recommended } : {}),
    ...(total > 1 ? { index, total } : {}),
    status: result.status,
  };
  if (result.status === "answered") {
    record.selected = [...result.selected];
    record.text = result.text;
  }
  return record;
}

/**
 * Validate a persisted `meta.ask` record loaded from storage or passed into rendering/compaction.
 * @param {unknown} record
 * @returns {record is AskRecord}
 */
function validRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const r = /** @type {Record<string, unknown>} */ (record);
  if (typeof r.status !== "string" || !VALID_STATUSES.has(r.status)) return false;

  const base = normalizeQuestion({
    question: r.question,
    mode: r.mode,
    ...(Array.isArray(r.options) && r.options.length > 0 ? { options: r.options } : {}),
    ...(r.recommended !== undefined ? { recommended: r.recommended } : {}),
  });
  if (!base) return false;
  // Require normalized options array explicitly on stored records.
  if (!Array.isArray(r.options) || r.options.length !== base.options.length) return false;

  if (r.index !== undefined || r.total !== undefined) {
    if (!isStrictInteger(r.index) || !isStrictInteger(r.total)) return false;
    if (r.total < 2 || r.total > MAX_CARDS || r.index < 1 || r.index > r.total) return false;
  }

  if (r.status === "answered") {
    return validateAnswer(base, "answer", r.selected, r.text).ok;
  }
  if (r.selected !== undefined || r.text !== undefined) return false;
  return true;
}

/** Collapse whitespace for compact single-line display and clip to at most `max` Unicode codepoints (never splitting surrogate pairs). @param {string} text @param {number} max */
function clipText(text, max) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const cps = Array.from(clean);
  if (cps.length <= max) return clean;
  return cps.slice(0, Math.max(0, max - 1)).join("").trimEnd() + "…";
}

/**
 * Human-readable right-hand outcome text for an `AskRecord` (`selected labels · text` or status).
 * @param {AskRecord} record
 * @returns {string}
 */
function formatOutcome(record) {
  if (record.status === "answered") {
    const labels = (record.selected || []).map((i) => record.options[i]).filter(Boolean);
    const note = String(record.text || "").replace(/\s+/g, " ").trim();
    const parts = [...labels, ...(note ? [note] : [])];
    return parts.join(" · ") || "Answered";
  }
  if (record.status === "skipped") return "Skipped";
  if (record.status === "cancelled") return "Cancelled";
  return "Interrupted";
}

/**
 * Concise single-line summary for collapsed `<details class="ask-history">` and chat search indexing:
 * `"<question> — <selected labels · text or status>"`.
 * @param {AskRecord} record
 * @returns {string}
 */
function formatSummary(record) {
  const q = clipText(record.question, 140);
  const outcome = clipText(formatOutcome(record), 140);
  return `${q} — ${outcome}`;
}

/**
 * Verbatim history block for compaction `transcriptOf()` (preserves original question text and raw outer answer whitespace).
 * @param {AskRecord} record
 * @returns {string}
 */
function formatHistoryLine(record) {
  const q = String(record.question ?? "");
  if (record.status === "answered") {
    const labels = (record.selected || []).map((i) => record.options[i]).filter(Boolean);
    const rawText = typeof record.text === "string" ? record.text : "";
    const hasText = rawText.trim().length > 0;
    if (labels.length && hasText) return `Question: ${q}\nSelected: ${labels.join(" · ")}\nAnswer: ${rawText}`;
    if (labels.length) return `Question: ${q}\nAnswer: ${labels.join(" · ")}`;
    return `Question: ${q}\nAnswer: ${rawText}`;
  }
  if (record.status === "skipped") return `Question: ${q}\nAnswer: Skipped`;
  if (record.status === "cancelled") return `Question: ${q}\nAnswer: Cancelled`;
  return `Question: ${q}\nAnswer: Interrupted`;
}

module.exports = {
  ASK_TOOL_NAME,
  MAX_CARDS,
  MIN_OPTIONS,
  MAX_OPTIONS,
  MAX_QUESTION_CHARS,
  MAX_OPTION_CHARS,
  MAX_TEXT_CHARS,
  SCHEMA,
  TOOL_DESCRIPTION,
  TOOL_DEF,
  codepointLength,
  validText,
  clipText,
  normalizeQuestion,
  canonicalKey,
  validateAnswer,
  formatToolOutput,
  buildRecord,
  validRecord,
  formatOutcome,
  formatSummary,
  formatHistoryLine,
};
