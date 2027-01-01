// @ts-check
"use strict";
/**
 * The Assist lane's text protocol (see lanes.js): reading the tool requests an Assist model writes in its reply,
 * and rendering a stored chat as the plain user/assistant text such a model takes. Chats are stored the same way on
 * both lanes (native tool calls, one tool message per result), so everything else in Solder is unchanged: a reply's
 * requests are parsed into tool_calls before they're stored, and rendered back as tool blocks when sent.
 * The parser is ported from Alloy's, tuned on months of real replies. No vscode here: tested under node.
 */
const { ASK, TOOLS, BRAIN_TOOLS_SPEC, TEXTS, RESULTS, RUN, TESTS, ASSIST, assistText } = require("./prompt.js");
const { ASK_TOOL_NAME, normalizeQuestion, validRecord } = require("./asks.js");
/** Combined tool catalog recognized by the Assist text protocol parser. */
const KNOWN_TOOLS = /** @type {Record<string, any>} */ ({ ...TOOLS, ...BRAIN_TOOLS_SPEC });

// ================================================================ finding requests in a reply

/** A fence: two or more backticks, a tag, then a newline (or straight into JSON). */
const FENCE = /`{2,}[ \t]*([A-Za-z0-9_+#.-]*)[ \t]*(?:\r?\n|(?=[{[]))/g;
/** Starts like a request: {"tool": …, {"name": …, and similar, maybe inside a list. */
const TOOLISH = /^\s*\[?\s*\{\s*['"\u201c\u201d]?(?:tool|tool_name|name|function|action|type)['"\u201c\u201d]?\s*:/i;
/** Nothing but a request starts like this, whatever its block's tag. */
const SURELY_TOOL = /^\s*\[?\s*\{\s*['"\u201c\u201d]?(?:tool|tool_name|function|action)['"\u201c\u201d]?\s*:/i;
const PLAIN_TAGS = new Set(["", "json", "json5", "jsonc", "js", "javascript"]);
/** Tags where explicit `default_api.<tool>(...)` call-syntax blocks are accepted as tool requests. */
const CALL_SYNTAX_TAGS = new Set(["", "python", "py"]);
/** Explicit `default_api.<tool>(...)` or `print(default_api.<tool>(...))` — never ordinary user Python code. */
const DEFAULT_API_CALL = /^\s*(?:print\s*\(\s*)?default_api\.[A-Za-z_][A-Za-z0-9_]*\s*\(/;
const CLOSING_FENCE = /\r?\n[ \t]*`{2,}[ \t]*(?=\r?\n|$)/g;
/** Ordinary JSON whitespace (spaces, tabs, one or more LF/CRLF blank lines) before a closing fence line (even at EOF). */
const CLOSE_AFTER_JSON = /^(?:[ \t]*\r?\n)+[ \t]*`{2,}[ \t]*(?=\r?\n|$)|^[ \t]*`{2,}[ \t]*(?=\r?\n|$)/;
/** Top-level line starting a bare JSON object or array of objects (allows whitespace after `[`, matching TOOLISH). */
const BARE_START = /(?:^|\r?\n)[ \t]*(?=\[\s*\{|\{)/g;

/**
 * Every request in a reply, in order: {start, end, call, problem, tagged}.
 * - Blocks tagged tool… always count; a broken one gets a "send it again".
 * - So does any block, whatever its tag, that starts with {"tool": nothing but a request starts that way.
 * - Other plain or json blocks, and bare JSON ending the reply, count only when they really are a request for a
 *   known tool, so an answer that shows ordinary JSON (a package.json) is never taken for one.
 * - A block that can't be read, with more prose after it, is an example in an explanation: left as text. Unless the
 *   reply holds a request that can be read: then it's one of the reply's requests gone wrong, and is kept as that (left
 *   as text, it was dropped without a word, and so were the requests after it).
 * @param {string} text
 */
function findRequests(text) {
  /** @type {{start: number, call: any, problem: string, tagged: boolean}[]} */
  const found = [];
  // A fence inside a request already found (an example in a file it writes) is part of that request, never another.
  let inside = -1;
  for (const match of text.matchAll(FENCE)) {
    const start = /** @type {number} */ (match.index);
    if (start < inside) continue;
    const tag = match[1].toLowerCase();
    const body = text.slice(start + match[0].length);
    if (tag.startsWith("tool") || SURELY_TOOL.test(body)) {
      found.push(...attempt(body, true).map((tried) => ({ start, ...tried, tagged: true })));
      inside = requestEnd(text, start);
    } else if (PLAIN_TAGS.has(tag) && TOOLISH.test(body)) {
      const tried = attempt(body, true);
      // Restore strict first-entry admission so ordinary data lists stay prose; admit ask-first mixed arrays only for rejection.
      if (tried[0].call || (/** @type {any} */ (tried[0]).unavailableAsk && tried.some((t) => t.call))) {
        found.push(...tried.map((t, n) => ({ start, ...t, tagged: n > 0 || !!/** @type {any} */ (t).unavailableAsk })));
        inside = requestEnd(text, start);
      }
    } else if (CALL_SYNTAX_TAGS.has(tag) && DEFAULT_API_CALL.test(body)) {
      const tried = attempt(body, true);
      if (tried[0]?.call || /** @type {any} */ (tried[0])?.unavailableAsk) {
        found.push(...tried.map((t, n) => ({ start, ...t, tagged: n > 0 || !!/** @type {any} */ (t).unavailableAsk })));
        inside = requestEnd(text, start);
      }
    }
  }
  if (!found.length) {
    const start = trailingStart(text); // unfenced JSON that ends the reply
    if (start !== null) {
      const tried = attempt(text.slice(start));
      if (tried[0].call || (/** @type {any} */ (tried[0]).unavailableAsk && tried.some((t) => t.call))) {
        found.push(...tried.map((t, n) => ({ start, ...t, tagged: n > 0 || !!/** @type {any} */ (t).unavailableAsk })));
      }
    }
  }
  if (!found.length) {
    // The fence forgotten: one or more lines starting bare requests (even with trailing prose).
    let bareEnd = -1;
    for (const match of text.matchAll(BARE_START)) {
      const at = /** @type {number} */ (match.index) + match[0].length;
      if (at < bareEnd) continue;
      if (SURELY_TOOL.test(text.slice(at))) {
        found.push(...attempt(text.slice(at)).map((tried) => ({ start: /** @type {number} */ (match.index), ...tried, tagged: true })));
        bareEnd = requestEnd(text, at);
      }
    }
  }
  const spans = found.map((r) => [r.start, requestEnd(text, r.start)]);
  const kept = found.map((r, n) => ({ ...r, end: spans[n][1] })).filter((r, n) => {
    if (r.call) return true;
    // Unreadable, among requests that can be read: a request that went wrong, not an example.
    if (r.tagged && found.some((other) => other.call)) return true;
    // Unreadable: kept (to ask again) only when no prose follows outside the other requests.
    let after = text.slice(spans[n][1]);
    for (const [s, e] of spans.filter(([s]) => s >= spans[n][1]).reverse()) {
      after = after.slice(0, s - spans[n][1]) + after.slice(e - spans[n][1]);
    }
    return !/[\p{L}]{3}/u.test(after);
  });
  // When the reply already contains a runnable tool call, scan text outside matched call spans for any explicit
  // `ask_user` call (e.g. separate ```json {"name":"ask_user",...} or bare top-level {"tool":"ask_user",...} line)
  // without looking inside quoted string content of other tool calls and without promoting ordinary data lists.
  if (kept.some((r) => r.call) && !kept.some((r) => /** @type {any} */ (r).unavailableAsk)) {
    const outsideStart = findOutsideAskAttempt(text, kept);
    if (outsideStart >= 0) {
      kept.push({ start: outsideStart, end: outsideStart, call: null, problem: ASK.unavailable, unknown: ASK_TOOL_NAME, unavailableAsk: true, tagged: true });
      kept.sort((a, b) => a.start - b.start);
    }
  }
  return kept;
}

/**
 * Scan slices of `text` strictly outside matched request spans for explicit `ask_user` call objects across
 * fenced blocks (`tool`/`json`/call-syntax) and bare top-level JSON lines. Returns the earliest start offset, or -1.
 * @param {string} text @param {{start: number, end: number}[]} kept
 * @returns {number}
 */
function findOutsideAskAttempt(text, kept) {
  const ordered = kept.map((r) => [r.start, r.end]).sort((a, b) => a[0] - b[0]);
  /** @type {[number, number][]} */
  const gaps = [];
  let cursor = 0;
  for (const [s, e] of ordered) {
    if (s > cursor) gaps.push([cursor, s]);
    if (e > cursor) cursor = e;
  }
  if (cursor < text.length) gaps.push([cursor, text.length]);

  for (const [gapStart, gapEnd] of gaps) {
    const slice = text.slice(gapStart, gapEnd);
    /** @type {[number, number][]} */
    const fencedSpans = [];
    let inside = -1;
    for (const match of slice.matchAll(FENCE)) {
      const start = /** @type {number} */ (match.index);
      if (start < inside) continue;
      const tag = match[1].toLowerCase();
      const body = slice.slice(start + match[0].length);
      const end = requestEnd(slice, start);
      fencedSpans.push([start, end]);
      inside = end;
      const checkFence = tag.startsWith("tool") || SURELY_TOOL.test(body)
        || (PLAIN_TAGS.has(tag) && TOOLISH.test(body))
        || (CALL_SYNTAX_TAGS.has(tag) && DEFAULT_API_CALL.test(body));
      if (checkFence && attempt(body, true).some((t) => /** @type {any} */ (t).unavailableAsk)) {
        return gapStart + start;
      }
    }
    const inFence = (/** @type {number} */ pos) => fencedSpans.some(([s, e]) => pos >= s && pos < e);
    let bareEnd = -1;
    for (const match of slice.matchAll(BARE_START)) {
      const at = /** @type {number} */ (match.index) + match[0].length;
      if (at < bareEnd || inFence(at)) continue;
      const rest = slice.slice(at);
      if (!TOOLISH.test(rest)) continue;
      if (attempt(rest).some((t) => /** @type {any} */ (t).unavailableAsk)) {
        return gapStart + /** @type {number} */ (match.index);
      }
      bareEnd = requestEnd(slice, at);
    }
  }
  return -1;
}

/**
 * Scan one or more consecutive balanced JSON values starting at `text` (handles {..}\n{..} inside a block or trailing bare JSON).
 * @param {string} text @returns {{blocks: string[], consumed: number}}
 */
function balancedSequence(text) {
  /** @type {string[]} */
  const blocks = [];
  let pos = 0;
  while (pos < text.length) {
    const rest = text.slice(pos);
    const ws = rest.length - rest.trimStart().length;
    const trimmed = rest.slice(ws);
    if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) break;
    if (blocks.length && !TOOLISH.test(trimmed)) break;
    try {
      const one = balanced(trimmed);
      blocks.push(one);
      pos += ws + one.length;
    } catch { break; }
  }
  return { blocks, consumed: pos };
}

/** Where a request starting at `start` ends: after its closing fence, or after its JSON. @param {string} text @param {number} start */
function requestEnd(text, start) {
  const open = new RegExp(FENCE.source, "y");
  open.lastIndex = start;
  const fenced = open.exec(text);
  if (fenced) {
    // Scan past consecutive balanced JSON blocks inside this fence, then consume a closing fence ONLY if it follows
    // directly (so an unclosed block never swallows the next ```tool block).
    const from = start + fenced[0].length;
    const body = text.slice(from);
    const seq = balancedSequence(body);
    if (seq.blocks.length) {
      const after = from + seq.consumed;
      const tail = text.slice(after);
      // Inside a fence, accept the balanced JSON sequence only if optional whitespace and a closing fence (or EOF) follow directly;
      // trailing garbage usually means an unescaped `"` followed by `}` closed the prefix early.
      const rem = tail.trimStart();
      if (!rem) return after;
      const closeHere = CLOSE_AFTER_JSON.exec(tail);
      if (closeHere) return after + closeHere[0].length;
      if (new RegExp(FENCE.source, "y").test(rem)) return after;
    }
    const py = callSyntaxSequence(body);
    if (py.calls.length && !py.broken) {
      const after = from + py.consumed;
      const tail = text.slice(after);
      const closeHere = /^[ \t]*(?:#[^\r\n]*)?\r?\n[ \t]*`{2,}[ \t]*(?=\r?\n|$)/.exec(tail) || /^[ \t]*`{2,}[ \t]*(?=\r?\n|$)/.exec(tail);
      return closeHere ? after + closeHere[0].length : after;
    }
    // Unreadable/broken JSON: search up to nextRequestAt(body), preferring a closing fence preceded by "}" so an
    // inner code fence inside write_file's content doesn't prematurely end the block.
    const next = nextRequestAt(body);
    const fences = [...body.matchAll(CLOSING_FENCE)].filter((m) => /** @type {number} */ (m.index) <= next);
    const afterBrace = [...fences].reverse().find((m) => body.slice(0, m.index).trimEnd().endsWith("}"));
    const chosen = afterBrace || fences[0];
    return chosen ? from + /** @type {number} */ (chosen.index) + chosen[0].length : from + next;
  }
  const body = text.slice(start);
  const seq = balancedSequence(body);
  return seq.blocks.length ? start + seq.consumed : text.length;
}

/** Where one or more unfenced JSON requests that end the reply begin, or null. @param {string} text */
function trailingStart(text) {
  const tail = text.trimEnd().replace(/`+$/, "").trimEnd();
  if (!/[}\]]$/.test(tail)) return null;
  const opens = [...text.matchAll(/[{[]/g)].map((m) => /** @type {number} */ (m.index));
  for (const at of opens) {
    if (!TOOLISH.test(text.slice(at))) continue;
    const slice = text.slice(at);
    const seq = balancedSequence(slice);
    if (!seq.blocks.length) continue;
    const endTrimmed = slice.trimEnd().replace(/`+$/, "").trimEnd();
    if (seq.consumed === endTrimmed.length) return at;
  }
  return null;
}

/** The {...} or [...] text starts with, by bracket depth, quotes respected. Throws when unbalanced. @param {string} text */
function balanced(text) {
  let depth = 0, quote = "", escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === quote) quote = ""; }
    else if (c === '"') quote = c;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") { depth--; if (depth === 0) return text.slice(0, i + 1); }
  }
  throw new Error("unbalanced");
}

// ================================================================ reading one request leniently

/** @type {Record<string, string>} */
const SMART = { "\u201c": '"', "\u201d": '"', "\u2018": "'", "\u2019": "'" };

/**
 * JSON with the usual slips forgiven: raw newlines and tabs inside strings, \W-style escapes in Windows paths,
 * trailing commas, curly quotes. Returns the parsed value, or throws. @param {string} text
 */
function decode(text) {
  const trimmed = text.trimStart();
  const body = balanced(trimmed);
  if (trimmed.slice(body.length).trim()) throw new Error("trailing content");
  // Valid JSON is taken as it is: the forgiving passes below are only for what doesn't parse.
  try { return JSON.parse(body); } catch { /* forgive the usual slips */ }
  const straight = body.replace(/[\u201c\u201d\u2018\u2019]/g, (c) => SMART[c]);
  for (const candidate of [body, straight]) {
    for (const fixed of [candidate, invalidEscapes(candidate)]) {
      try { return JSON.parse(withoutTrailingCommas(rawControls(fixed))); } catch { /* next */ }
    }
  }
  throw new Error("not JSON");
}

/** Real newlines, tabs and carriage returns inside strings, escaped (JSON.parse rejects them; models write them). @param {string} text */
function rawControls(text) {
  let out = "", inString = false, escaped = false;
  for (const c of text) {
    if (inString) {
      if (escaped) { escaped = false; out += c; continue; }
      if (c === "\\") { escaped = true; out += c; continue; }
      if (c === '"') { inString = false; out += c; continue; }
      out += c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : c;
    } else { if (c === '"') inString = true; out += c; }
  }
  return out;
}
/**
 * A backslash that isn't a JSON escape (C:\Users\W…), doubled. A valid escape is taken as a pair, so the second
 * backslash of an escaped one (\\) is never doubled on its own. @param {string} text
 */
const invalidEscapes = (text) => text.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})|\\/g, (pair, valid) => valid ? pair : "\\\\");
/** A comma right before a } or ], outside strings, left out (a ",]" inside a string is text). @param {string} text */
function withoutTrailingCommas(text) {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === ",") {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === "}" || text[next] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** Fields that hold a path: their \t and \n stay backslash-and-letter when salvaged (C:\temp\new). */
const PATH_FIELDS = new Set(["path", "from", "to"]);
/** Arguments that name files: no real path holds a tab, a line break or a backspace, so one there was a \t, \n… */
const PATH_ARGUMENTS = ["path", "from", "to", "glob"];
/** @type {Record<string, string>} */
const CONTROL_LETTERS = { "\t": "\\t", "\n": "\\n", "\r": "\\r", "\b": "\\b", "\f": "\\f" };
/**
 * A path written with single backslashes (src\tools\new.ps1) reads as JSON escapes: \t and \n became a tab and a line
 * break. In the arguments that name files they're put back as backslash and letter; text arguments are never touched.
 * @param {Record<string, any>} args changed in place @returns {Record<string, any>}
 */
function pathsAsWritten(args) {
  for (const arg of PATH_ARGUMENTS) {
    if (typeof args[arg] === "string") args[arg] = args[arg].replace(/[\t\n\r\b\f]/g, (c) => CONTROL_LETTERS[c]);
  }
  return args;
}
/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A request whose JSON is broken (most often an unescaped " inside a long content), read by its field names. Only the
 * named tool's own argument names split it, each once, so code inside content holding {"path": …} can't break it.
 * @param {string} text @returns {Record<string, any>} throws when it can't tell which tool
 */
function salvage(text) {
  let body = text.trimStart();
  if (!body.startsWith("{")) throw new Error("no object");
  // The closing fence: the last one right after a }, since content can hold code blocks of its own; but never past the
  // start of the reply's next request (that one is read, and run, on its own).
  const next = nextRequestAt(body);
  let closed = false;
  for (const f of [...body.matchAll(/\r?\n[ \t]*`{2,}/g)].reverse()) {
    if (/** @type {number} */ (f.index) > next) continue;
    if (body.slice(0, f.index).trimEnd().endsWith("}")) { body = body.slice(0, f.index); closed = true; break; }
  }
  if (!closed && next < body.length) throw new Error("runs into the next request");
  const nameMatch = /[{,]\s*["'\u201c\u201d]?(?:tool|tool_name|name|function|action)["'\u201c\u201d]?\s*:\s*["'\u201c\u201d]?([A-Za-z_-]+)/i.exec(body);
  const tool = nameMatch && canonical(nameMatch[1]);
  if (!tool || !Object.hasOwn(KNOWN_TOOLS, tool)) throw new Error("no tool");
  const propNames = Object.keys(KNOWN_TOOLS[tool][1]);
  const aliasNames = propNames.flatMap((p) => ALIASES[p] || []);
  const names = [...new Set(["tool", "tool_name", "name", "function", "action", "arguments", "args", "parameters", "params", "input",
    ...propNames, ...aliasNames])];
  // Require quoted JSON keys so unquoted JS objects (e.g. { path: "other.js" }) inside content cannot hijack fields.
  const field = new RegExp(`([{,])\\s*["'\u201c\u201d](${names.map(escapeRe).join("|")})["'\u201c\u201d]\\s*:\\s*`, "gi");
  const allMatches = [...body.matchAll(field)];
  const bodyKeys = new Set(["content", "old_text", "new_text", "old", "old_string", "new", "new_string", "text", "contents", "data"]);
  const firstBodyIndex = allMatches.find((m) => bodyKeys.has(m[2].toLowerCase()))?.index ?? Infinity;
  // On file-writing tools, if a field first appears after a text-body field AND occurs more than once, refuse salvage
  // so code inside content holding {"path": ...} can never corrupt a write target (let ASSIST.repair ask again safely).
  if (tool === "write_file" || tool === "edit_file") {
    /** @type {Map<string, number>} */
    const counts = new Map();
    /** @type {Map<string, number>} */
    const firstAt = new Map();
    for (const m of allMatches) {
      const k = m[2].toLowerCase();
      counts.set(k, (counts.get(k) || 0) + 1);
      if (!firstAt.has(k)) firstAt.set(k, /** @type {number} */ (m.index));
    }
    for (const [k, count] of counts) {
      if (count > 1 && (firstAt.get(k) ?? 0) > firstBodyIndex) throw new Error(`ambiguous field '${k}'`);
    }
  }
  const seen = new Set();
  const fields = allMatches.filter((m) => !seen.has(m[2].toLowerCase()) && seen.add(m[2].toLowerCase()));
  /** @type {Record<string, any>} */
  const data = {};
  fields.forEach((m, n) => {
    const key = m[2].toLowerCase();
    const from = /** @type {number} */ (m.index) + m[0].length;
    const to = n + 1 < fields.length ? /** @type {number} */ (fields[n + 1].index) : body.length;
    let value = body.slice(from, to).trim().replace(/,$/, "").trim();
    if (!value || value.startsWith("{")) return; // "arguments": { … }: its fields come next
    if (value[0] === '"' || value[0] === "'") {
      const inner = value.replace(/[}\]\s]+$/, "");
      const close = inner.lastIndexOf(value[0]);
      if (close <= 0) throw new Error(`'${m[2]}' has no closing quote`);
      value = inner.slice(1, close);
      value = PATH_FIELDS.has(key) ? value.replace(/\\([\\"/])/g, "$1")
        : value.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_, e) => e[0] === "u" ? String.fromCharCode(parseInt(e.slice(1), 16))
          : /** @type {Record<string, string>} */ ({ '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" })[e]);
    } else {
      value = value.replace(/[}\]\s]+$/, "");
      try { value = JSON.parse(value); } catch { /* kept as text */ }
    }
    if (!(key in data)) data[key] = value;
  });
  return data;
}

/**
 * Where a block's text meets the next request: the closing fence that's followed (after any words) by a fence that opens
 * a request. The text's length when there's none. @param {string} body
 */
function nextRequestAt(body) {
  for (const close of body.matchAll(/\r?\n[ \t]*`{2,}[ \t]*(?=\r?\n|$)/g)) {
    const open = new RegExp(FENCE.source, "g");
    open.lastIndex = /** @type {number} */ (close.index) + close[0].length;
    const m = open.exec(body);
    if (m && (m[1].toLowerCase().startsWith("tool") || SURELY_TOOL.test(body.slice(/** @type {number} */ (m.index) + m[0].length)))) {
      return /** @type {number} */ (close.index);
    }
  }
  return body.length;
}

// ================================================================ from a request to a call

const NAME_KEYS = ["tool", "tool_name", "name", "function", "action"];
const ARGUMENT_KEYS = ["arguments", "args", "parameters", "params", "input"];
/** Names models use for Solder's arguments. @type {Record<string, string[]>} */
const ALIASES = { path: ["file_path", "file", "filename", "filepath"], old_text: ["old", "old_string", "search"],
  new_text: ["new", "new_string", "replace", "replacement"], content: ["text", "contents", "data"],
  glob: ["pattern"], query: ["q", "text", "pattern"], from: ["source", "src"], to: ["destination", "dest", "target"] };
/** read_file, readFile and read-file are the same tool. @param {unknown} name */
const canonical = (name) => String(name).trim().replace(/([a-z])([A-Z])/g, "$1_$2").replace(/[-\s]+/g, "_").toLowerCase();

/**
 * Python-style `tool_code` call fallback: `read_file(path="x")`, `default_api.read_file("x")`, or
 * `print(default_api.read_file(path="x", start_line=1))`, one or more per block up to the closing fence.
 * Hand-written recursive-descent parser (no eval) supporting raw/triple-quoted strings, True/False/None,
 * numbers, flat arrays/dicts, and positional arguments mapped in tool schema order.
 * @param {string} text @returns {{calls: {tool: string, arguments: Record<string, any>}[], consumed: number, broken: boolean}}
 */
function callSyntaxSequence(text) {
  /** @type {{tool: string, arguments: Record<string, any>}[]} */
  const calls = [];
  let pos = 0;
  let broken = false;

  const skipWs = () => {
    while (pos < text.length) {
      if (/\s/.test(text[pos])) { pos++; continue; }
      if (text[pos] === "#") { while (pos < text.length && text[pos] !== "\n") pos++; continue; }
      break;
    }
  };
  const atFence = () => {
    if (text[pos] !== "`") return false;
    return /^`{2,}[ \t]*(?=\r?\n|$)/.test(text.slice(pos));
  };
  const readIdent = () => {
    const m = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(text.slice(pos));
    if (!m) return "";
    pos += m[0].length;
    return m[0];
  };
  const readString = () => {
    let raw = false;
    if ((text[pos] === "r" || text[pos] === "R" || text[pos] === "u" || text[pos] === "U")
      && (text[pos + 1] === '"' || text[pos + 1] === "'")) {
      raw = text[pos] === "r" || text[pos] === "R";
      pos++;
    }
    const q = text[pos];
    if (q !== '"' && q !== "'") throw new Error("expected string");
    const triple = text.slice(pos, pos + 3) === q.repeat(3);
    pos += triple ? 3 : 1;
    let out = "";
    while (pos < text.length) {
      if (triple && text.slice(pos, pos + 3) === q.repeat(3)) { pos += 3; return out; }
      if (!triple && text[pos] === q) { pos++; return out; }
      if (!triple && (text[pos] === "\n" || text[pos] === "\r")) throw new Error("unterminated string");
      if (text[pos] === "\\" && pos + 1 < text.length) {
        const next = text[pos + 1];
        if (raw) {
          // Raw Python strings keep backslashes verbatim (e.g. r"C:\temp\new.ps1"), while \" still escapes the quote.
          if (next === q) { out += "\\" + next; pos += 2; continue; }
          out += "\\"; pos++; continue;
        }
        if (next === "n") { out += "\n"; pos += 2; continue; }
        if (next === "r") { out += "\r"; pos += 2; continue; }
        if (next === "t") { out += "\t"; pos += 2; continue; }
        if (next === "b") { out += "\b"; pos += 2; continue; }
        if (next === "f") { out += "\f"; pos += 2; continue; }
        if (next === "\\" || next === '"' || next === "'" || next === "/") { out += next; pos += 2; continue; }
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(pos + 2, pos + 6))) {
          out += String.fromCharCode(Number.parseInt(text.slice(pos + 2, pos + 6), 16));
          pos += 6; continue;
        }
        // Unknown escape (e.g. \W in a Windows path): keep backslash + char literally, as Python does.
        out += "\\" + next; pos += 2; continue;
      }
      out += text[pos++];
    }
    throw new Error("unterminated string");
  };
  /** @param {number} depth @returns {any} */
  const readValue = (depth) => {
    if (depth > 8) throw new Error("too deep");
    skipWs();
    if (pos >= text.length) throw new Error("eof");
    const c = text[pos];
    if (c === '"' || c === "'" || ((c === "r" || c === "R" || c === "u" || c === "U") && (text[pos + 1] === '"' || text[pos + 1] === "'"))) {
      return readString();
    }
    if (c === "[") {
      pos++;
      /** @type {any[]} */
      const items = [];
      for (;;) {
        skipWs();
        if (text[pos] === "]") { pos++; return items; }
        items.push(readValue(depth + 1));
        skipWs();
        if (text[pos] === ",") { pos++; continue; }
        if (text[pos] === "]") { pos++; return items; }
        throw new Error("expected , or ]");
      }
    }
    if (c === "{") {
      pos++;
      /** @type {Record<string, any>} */
      const obj = {};
      for (;;) {
        skipWs();
        if (text[pos] === "}") { pos++; return obj; }
        const key = String(readValue(depth + 1));
        skipWs();
        if (text[pos] !== ":") throw new Error("expected :");
        pos++;
        obj[key] = readValue(depth + 1);
        skipWs();
        if (text[pos] === ",") { pos++; continue; }
        if (text[pos] === "}") { pos++; return obj; }
        throw new Error("expected , or }");
      }
    }
    const num = /^-?\d+(?:\.\d+)?(?![A-Za-z0-9_])/.exec(text.slice(pos));
    if (num) { pos += num[0].length; return Number(num[0]); }
    const word = /^(?:True|False|None|true|false|null)(?![A-Za-z0-9_])/.exec(text.slice(pos));
    if (word) {
      pos += word[0].length;
      if (word[0] === "True" || word[0] === "true") return true;
      if (word[0] === "False" || word[0] === "false") return false;
      return null;
    }
    throw new Error("unexpected value");
  };

  let lastGood = 0;
  for (;;) {
    skipWs();
    if (pos >= text.length || atFence()) break;
    const start = pos;
    let wrappedPrint = false;
    if (/^print\s*\(/.test(text.slice(pos))) {
      pos += /** @type {RegExpExecArray} */ (/^print\s*\(/.exec(text.slice(pos)))[0].length;
      skipWs();
      wrappedPrint = true;
    }
    let name = readIdent();
    if (!name) { pos = start; if (calls.length) broken = true; break; }
    while (text[pos] === ".") {
      pos++;
      const next = readIdent();
      if (!next) { name = ""; break; }
      name = next;
    }
    skipWs();
    if (!name || text[pos] !== "(") {
      pos = start;
      if (calls.length) broken = true;
      break;
    }
    pos++; // consume "("
    try {
      /** @type {Record<string, any>} */
      const args = {};
      /** @type {any[]} */
      const positional = [];
      for (;;) {
        skipWs();
        if (text[pos] === ")") { pos++; break; }
        const kw = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(?!=)/.exec(text.slice(pos));
        if (kw) {
          pos += kw[0].length;
          args[kw[1]] = readValue(0);
        } else {
          positional.push(readValue(0));
        }
        skipWs();
        if (text[pos] === ",") { pos++; continue; }
        if (text[pos] === ")") { pos++; break; }
        throw new Error("expected , or )");
      }
      if (wrappedPrint) {
        skipWs();
        if (text[pos] !== ")") throw new Error("expected ) for print");
        pos++;
      }
      if (text[pos] === ";") pos++;
      const canon = canonical(name);
      if (Object.hasOwn(KNOWN_TOOLS, canon) && positional.length) {
        const [, properties, required] = KNOWN_TOOLS[canon];
        const order = [...required, ...Object.keys(properties).filter((k) => !required.includes(k))];
        positional.forEach((value, idx) => {
          const key = order[idx];
          if (key && !(key in args)) args[key] = value;
        });
      }
      calls.push({ tool: name, arguments: args });
      lastGood = pos;
    } catch {
      pos = lastGood;
      broken = true;
      break;
    }
  }
  return { calls, consumed: lastGood, broken };
}

/**
 * A block's request, or its requests when it holds a list of them (each in order, as if written one after another).
 * @param {string} text @returns {{call: {name: string, args: Record<string, any>, salvaged?: boolean} | null, problem: string, unknown?: string}[]}
 */
function attempt(text, fenced = false) {
  const seq = balancedSequence(text);
  if (seq.blocks.length) {
    const rawTail = text.slice(seq.consumed);
    const rest = rawTail.trimStart();
    const fenceCloses = !rest || CLOSE_AFTER_JSON.test(rawTail) || new RegExp(FENCE.source, "y").test(rest);
    if (fenced && !fenceCloses && !TOOLISH.test(rest)) {
      // Unescaped quote followed by `}` inside a fenced tool request cut balanced() at a misleading valid prefix; salvage the full fenced body instead.
      const next = nextRequestAt(text);
      const fences = [...text.matchAll(CLOSING_FENCE)].filter((m) => /** @type {number} */ (m.index) <= next);
      const afterBrace = [...fences].reverse().find((m) => text.slice(0, m.index).trimEnd().endsWith("}"));
      const chosen = afterBrace || fences[0];
      const fullBody = chosen ? text.slice(0, chosen.index) : text.slice(0, next);
      try {
        const result = toCall(salvage(fullBody));
        if (result.call) result.call.salvaged = true;
        return [result];
      } catch {
        return [{ call: null, problem: "the block didn't hold valid JSON; quotes and backslashes inside strings need escaping" }];
      }
    }
    /** @type {{call: {name: string, args: Record<string, any>, salvaged?: boolean} | null, problem: string, unknown?: string}[]} */
    const out = [];
    for (const block of seq.blocks) {
      let value;
      try { value = decode(block); } catch { /* try salvage on this block */ }
      if (value !== undefined) {
        out.push(...(Array.isArray(value) && value.length ? value.map(toCall) : [toCall(value)]));
      } else {
        try {
          const result = toCall(salvage(block));
          if (result.call) result.call.salvaged = true;
          out.push(result);
        } catch {
          out.push({ call: null, problem: "the block didn't hold valid JSON; quotes and backslashes inside strings need escaping" });
        }
      }
    }
    // If another broken JSON request follows immediately inside the same block, parse/report it rather than dropping it.
    if (TOOLISH.test(rest)) {
      try {
        const result = toCall(salvage(rest));
        if (result.call) result.call.salvaged = true;
        out.push(result);
      } catch {
        out.push({ call: null, problem: "the block didn't hold valid JSON; quotes and backslashes inside strings need escaping" });
      }
    }
    return out;
  }
  const py = callSyntaxSequence(text);
  if (py.calls.length) {
    const out = py.calls.map(toCall);
    if (py.broken) out.push({ call: null, problem: "the block didn't hold valid JSON; quotes and backslashes inside strings need escaping" });
    return out;
  }
  try {
    const result = toCall(salvage(text));
    if (result.call) result.call.salvaged = true;
    return [result];
  } catch {
    return [{ call: null, problem: "the block didn't hold valid JSON; quotes and backslashes inside strings need escaping" }];
  }
}

/** @param {any} value @returns {{call: {name: string, args: Record<string, any>, salvaged?: boolean} | null, problem: string, unknown?: string, unavailableAsk?: boolean}} */
function toCall(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { call: null, problem: "the request wasn't a JSON object" };
  if (value.function && typeof value.function === "object") value = value.function; // OpenAI style
  const key = NAME_KEYS.find((k) => typeof value[k] === "string");
  if (!key) return { call: null, problem: "it didn't say which tool to use" };
  const name = canonical(value[key]);
  if (name === ASK_TOOL_NAME) return { call: null, problem: `there's no tool called '${value[key]}'`, unknown: String(value[key]), unavailableAsk: true };
  if (name === "delegate" || !Object.hasOwn(KNOWN_TOOLS, name)) return { call: null, problem: `there's no tool called '${value[key]}'`, unknown: String(value[key]) };
  let args = ARGUMENT_KEYS.map((k) => value[k]).find((v) => v !== undefined && v !== "");
  if (typeof args === "string") { try { args = decode(args); } catch { args = undefined; } }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    args = Object.fromEntries(Object.entries(value).filter(([k]) => k !== key && k !== "type"));
  } else args = { ...args };
  const [, properties, required] = KNOWN_TOOLS[name];
  for (const arg of Object.keys(properties)) {
    if (arg in args) continue;
    const alias = (ALIASES[arg] || []).find((a) => a in args && !(a in properties));
    if (alias) { args[arg] = args[alias]; delete args[alias]; }
  }
  pathsAsWritten(args);
  for (const arg of /** @type {string[]} */ (required)) {
    if (args[arg] === undefined || args[arg] === null) return { call: null, problem: `${name} needs '${arg}'` };
  }
  return { call: { name, args }, problem: "" };
}

/**
 * A reply's requests: the readable ones before the first that can't be read (whose problem is returned), whether any
 * request was found, and the visible text (what comes before the first request).
 * @param {string} reply @param {{cutOff?: boolean}} [options] cut off at the length limit: a salvaged last call may be missing its end
 * @returns {{calls: {name: string, args: Record<string, any>, salvaged?: boolean}[], problem: string, unknown: string, unavailableAsk?: boolean, found: boolean, visible: string, after: number}}
 *   after: how many requests came after the one that couldn't be read (none of them run: a later one may rely on it)
 */
function parseReply(reply, { cutOff = false } = {}) {
  const found = findRequests(String(reply || ""));
  const visible = found.length ? String(reply).slice(0, found[0].start).trimEnd() : String(reply || "");
  // Never execute any sibling tool call in an Assist reply that also attempts `ask_user` (any order or mixed array).
  if (found.some((r) => /** @type {any} */ (r).unavailableAsk)) {
    return {
      calls: [],
      problem: ASK.unavailable,
      unknown: ASK_TOOL_NAME,
      unavailableAsk: true,
      found: true,
      visible,
      after: Math.max(0, found.length - 1),
    };
  }
  /** @type {{name: string, args: Record<string, any>, salvaged?: boolean}[]} */
  const calls = [];
  let problem = "";
  let unknown = "";
  let after = 0;
  for (const [index, r] of found.entries()) {
    if (!r.call) { problem = r.problem || "it couldn't be read"; unknown = /** @type {any} */ (r).unknown || ""; after = found.length - index - 1; break; }
    calls.push(r.call);
  }
  // Cut off at the length limit: a last call that had to be pieced together may be missing its end, so it isn't run.
  // That's a request that couldn't be used, like any other: said, never dropped quietly.
  if (cutOff) {
    while (calls.length && calls[calls.length - 1].salvaged) {
      calls.pop();
      if (!problem) problem = "it was cut off before it ended";
      else after++;
    }
  }
  // The same tool with the same arguments twice (written twice) runs once.
  const seen = new Set();
  const unique = calls.filter((c) => {
    const k = c.name + stableJson(c.args); // every level kept (a replacer array would drop nested keys)
    return !seen.has(k) && seen.add(k);
  });
  return { calls: unique, problem, unknown, found: found.length > 0, visible, after };
}

/** A reply that says it's done, not what it will do. */
const DONE_WORDS = /^(?:done|saved|updated|fixed|changed|renamed|added|removed|created)\b/i;
/** "I'll inspect…", "Let me first check…": what it says it will do next in the workspace. */
const WILL_ACT = /\b(?:i'll|i will|let me|i'm going to|i am going to|next i'll|now i'll)(?:\s+[\w-]+){0,3}?\s+(?:inspect|read|check|look|locate|find|search|open|edit|update|change|add|rename|fix|write|create|move|remove|apply|implement|make)\b/i;
/** Waiting on you (an offer, or something you're asked to do first), not a step it means to take now. */
const OFFER = /\b(?:if you|when you(?:'re| are) ready|once you|just say|let me know|want me|would you|you'd like|happy to)\b/i;

/**
 * Whether an Assist reply with no request only says what it will do next ("I'll inspect `processOrders` first."): a
 * short reply, no question, no code, not a report of what's done, whose last sentence is a step in the workspace it
 * means to take. Such a reply ended the turn with nothing done. Kept narrow: an answer must never read as one.
 * @param {string} text the reply's visible text
 */
function promisesAction(text) {
  const s = String(text || "").replace(/[\u2018\u2019]/g, "'").trim();
  if (!s || s.length > 450 || s.includes("?") || s.includes("```") || DONE_WORDS.test(s.replace(/^[^\w]+/, ""))) return false;
  // Sentences end at . ! : ; or a line break, or run together ("first.I'll check") as some models write them.
  const last = s.split(/(?<=[.!:;])\s+|\n+|(?<=[.!])(?=[A-Z])/).map((part) => part.trim()).filter(Boolean).pop() || "";
  return WILL_ACT.test(last) && !OFFER.test(s);
}

const TOOLISH_KEYS = ["tool", "tool_name", "name", "function", "action", "type"];
const SURELY_KEYS = ["tool", "tool_name", "function", "action"];

/** Whether `body` could still become a JSON tool-request opening key as more tokens stream.
 * @param {string} body @param {string[]} keys */
function maybeToolPrefix(body, keys) {
  let s = body.trimStart();
  if (!s) return true;
  if (s[0] === "[") {
    s = s.slice(1).trimStart();
    if (!s) return true;
  }
  if (s[0] !== "{") return false;
  s = s.slice(1).trimStart();
  if (!s) return true;
  if (s[0] === '"' || s[0] === "'" || s[0] === "\u201c" || s[0] === "\u201d") {
    s = s.slice(1);
    if (!s) return true;
  }
  const m = /^([A-Za-z_]*)(?:['"\u201c\u201d]?[ \t]*:?)$/.exec(s);
  if (!m) return false;
  const lower = m[1].toLowerCase();
  return keys.some((k) => k.startsWith(lower));
}

/** Classify a fenced block as a confirmed tool payload ("cut"), ambiguous while streaming ("wait"), or ordinary content ("show").
 * @param {string} tag @param {string} body @param {boolean} streaming @returns {"cut" | "wait" | "show"} */
function classifyFenceBody(tag, body, streaming) {
  if (tag.startsWith("tool")) return "cut";
  if (CALL_SYNTAX_TAGS.has(tag)) {
    if (DEFAULT_API_CALL.test(body)) return "cut";
    if (streaming) {
      const t = body.trimStart();
      if (t && !t.includes("\n") && ("default_api.".startsWith(t) || "print(default_api.".startsWith(t) || /^\s*(?:print\s*\(\s*)?default_api\./.test(body))) {
        return "wait";
      }
    }
  }
  if (SURELY_TOOL.test(body)) return "cut";
  if (PLAIN_TAGS.has(tag)) {
    if (TOOLISH.test(body)) {
      const val = /^\s*\[?\s*\{\s*['"\u201c\u201d]?(?:tool|tool_name|name|function|action|type)['"\u201c\u201d]?\s*:\s*['"\u201c\u201d]([A-Za-z0-9_.-]+)['"\u201c\u201d]/i.exec(body);
      if (val) return Object.hasOwn(KNOWN_TOOLS, canonical(val[1])) ? "cut" : "show";
      if (streaming && /^\s*\[?\s*\{\s*['"\u201c\u201d]?(?:name|type)['"\u201c\u201d]?\s*:\s*(?:['"\u201c\u201d][A-Za-z0-9_.-]*)?$/i.test(body)) return "wait";
      return "show";
    }
    if (streaming && maybeToolPrefix(body, TOOLISH_KEYS)) return "wait";
    return "show";
  }
  if (streaming && body.trimStart() && maybeToolPrefix(body, SURELY_KEYS)) return "wait";
  return "show";
}

/**
 * While a reply streams (or after a partial disconnect): only the words before a tool request, keeping ordinary JSON
 * and code blocks visible once their opening makes clear they are not a private tool payload.
 * @param {string} text @param {boolean} [streaming]
 */
function visibleText(text, streaming = false) {
  const s = String(text || "");
  const bareRe = /(?:^|\n)[ \t]*\{\s*["']?(?:tool|tool_name)["']?\s*:/i;
  const openRe = /(`{2,})[ \t]*([A-Za-z0-9_+#.-]*)[ \t]*(?:\r?\n|(?=[{[]))/g;
  let pos = 0;
  let insideOpenFence = false;
  while (pos < s.length) {
    openRe.lastIndex = pos;
    const fence = openRe.exec(s);
    const bare = bareRe.exec(s.slice(pos));
    const bareAt = bare ? pos + bare.index : -1;
    if (bareAt >= 0 && (!fence || bareAt < fence.index)) {
      return s.slice(0, bareAt).trimEnd();
    }
    if (!fence) break;
    const start = fence.index;
    const ticks = fence[1].length;
    const tag = fence[2].toLowerCase();
    const bodyStart = start + fence[0].length;
    const body = s.slice(bodyStart);
    const kind = classifyFenceBody(tag, body, streaming);
    if (kind === "cut" || kind === "wait") return s.slice(0, start).trimEnd();
    const close = new RegExp(`(?:^|\\r?\\n)[ \\t]*\`{${ticks},}[ \\t]*(?=\\r?\\n|$)`).exec(body);
    if (!close) {
      insideOpenFence = true;
      break;
    }
    pos = bodyStart + close.index + close[0].length;
  }
  if (streaming && !insideOpenFence) {
    const rest = s.slice(pos);
    const trail = /`{2,}[ \t]*[A-Za-z0-9_-]*$|`{1,3}$/.exec(rest);
    if (trail) return s.slice(0, pos + trail.index);
  }
  return s;
}

/**
 * While a reply streams: the tool requests written so far, as the Tool lane reports calls being written (the tool, how
 * much of it there is, the file it's about), for the panel's "Writing … so far". The last one may still be coming.
 * A reply's requests aren't shown as they're written, so without this a long write looked like nothing was happening.
 * @param {string} text @returns {{name: string, chars: number, path: string}[]}
 */
function draftingRequests(text) {
  const s = String(text || "");
  /** @type {{name: string, chars: number, path: string}[]} */
  const out = [];
  let inside = -1;
  for (const match of s.matchAll(FENCE)) {
    const start = /** @type {number} */ (match.index);
    if (start < inside) continue;
    const from = start + match[0].length;
    const body = s.slice(from, from + 600);
    if (!(match[1].toLowerCase().startsWith("tool") || SURELY_TOOL.test(body))) continue;
    inside = requestEnd(s, start);
    const name = /["'“”]?(?:tool|tool_name|name|function|action)["'“”]?\s*:\s*["'“”]?([A-Za-z_-]+)/.exec(body)?.[1]
      || /^\s*(?:print\s*\(\s*)?(?:[A-Za-z_][A-Za-z0-9_]*\.)*([A-Za-z_][A-Za-z0-9_-]*)\s*\(/.exec(body)?.[1] || "";
    // The file it's about, when that's said before any long text (which may hold a "path" of its own).
    const long = body.search(/"(?:content|new_text|old_text)"\s*:/);
    const found = /"(?:path|file_path|file|to)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(body);
    const file = found && (long === -1 || found.index < long) ? found[1].replace(/\\\\/g, "\\") : "";
    out.push({ name: canonical(name), chars: inside - from, path: file });
  }
  return out;
}

// ================================================================ rendering a stored chat as Assist turns

/** The longest run of backticks in text, plus one (at least three), so output can't close its own fence. @param {string} text */
function fence(text) {
  const longest = Math.max(0, ...(String(text).match(/`+/g) || []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * One result, as Alloy has worded them on Assist models.
 * @param {string} label e.g. "read_file src/app.js" @param {string} output @param {boolean} failed @param {boolean} closing
 */
function resultMessage(label, output, failed, closing) {
  const f = fence(output);
  const lead = failed ? ASSIST.resultFailed(label) : ASSIST.resultOk(label);
  // Only the line breaks at its end go: spaces or a tab at the end of its last line are the file's, and an edit that
  // copies that line needs them.
  return `${lead}\n\n${f}\n${String(output).replace(/[\r\n]+$/, "")}\n${f}` + (closing ? `\n\n${ASSIST.resultClosing}` : "");
}

/** Stands in for a text's variable part (a file, your note) while Solder's own lines are worked out. */
const MARK = "\u0001";
/** The phrases ASSIST.swaps puts in first person. */
const SWAP_FROMS = ASSIST.swaps.map(([from]) => from);

/**
 * Build whole-line matchers for Solder's own lines that say "the user" in a group of prompt tables.
 * @param {any[]} groups
 */
function buildOwnLines(groups) {
  /** @type {string[]} */
  const texts = [];
  const collect = (/** @type {any} */ value) => {
    if (typeof value === "string") texts.push(value);
    else if (typeof value === "function") {
      try {
        const zero = value();
        if (typeof zero === "string") texts.push(zero);
      } catch { /* requires arguments */ }
      try {
        const filled = value(...Array.from({ length: Math.max(1, value.length) }, () => MARK));
        if (typeof filled === "string") texts.push(filled);
      } catch { /* it takes no text there */ }
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (key === "tool") continue;
        collect(child);
      }
    }
  };
  for (const group of groups) collect(group);
  const lines = new Set(texts.flatMap((text) => text.split("\n")).filter((line) => SWAP_FROMS.some((from) => line.includes(from))));
  return [...lines].map((line) => {
    const parts = line.split(MARK);
    const lead = line.startsWith("(") ? "(Error: |[^\\t\\n]* \\d+ )?" : "(Error: )?";
    return { parts, pattern: new RegExp(`^${lead}${parts.map(escapeRe).join("([^\\n]*?)")}$`) };
  });
}

/**
 * Solder's own lines that say "the user", each as the pattern of a whole line: every text in TEXTS and RESULTS that
 * holds a phrase ASSIST.swaps turns into first person, line by line, with its variable parts (a file, your note) left
 * open. A line counts only whole, with nothing before it but "Error: " (a tool's error) or, for a note in brackets, the
 * place it's about ("src/a.js 12 (…)"): a file's lines come numbered, search hits after their place, so a line of a
 * file that quotes Solder's words is never taken for Solder speaking.
 */
const OWN_LINES = buildOwnLines([TEXTS, RESULTS]);
/** Execution-wrapper lines (RUN and TESTS): applied ONLY to Solder-owned execution wrappers, never program stdout. */
const EXEC_OWN_LINES = buildOwnLines([RUN, TESTS]);

/**
 * A tool message's text as the Assist lane sends it: Solder's own lines in first person ("I declined this."), and
 * everything else exactly as it came (a file's text, search hits, a diff, another program's error, your own words). The
 * whole text used to be rewritten, so a file that quoted one of those phrases reached the model changed, and an edit
 * copying the line missed. @param {string} text @param {{execution?: boolean}} [options]
 */
function assistResult(text, options = {}) {
  const s = String(text);
  if (!SWAP_FROMS.some((from) => s.includes(from))) return s;
  const matchers = options.execution ? [...OWN_LINES, ...EXEC_OWN_LINES] : OWN_LINES;
  return s.split("\n").map((line) => {
    if (!SWAP_FROMS.some((from) => line.includes(from))) return line;
    for (const own of matchers) {
      const m = own.pattern.exec(line);
      if (m) return (m[1] || "") + own.parts.map((part, n) => assistText(part) + (n < own.parts.length - 1 ? m[n + 2] : "")).join("");
    }
    return line;
  }).join("\n");
}

/**
 * Render a stored tool message's text for Assist carry-over, converting RUN/TESTS wrappers only on
 * Solder-owned framing/keep text and never rewriting lines inside captured command or test stdout.
 * @param {any} t @param {string} text
 */
function assistToolResult(t, text) {
  const name = t.meta?.name;
  if (name !== "run" && name !== "run_tests") return assistResult(text);
  const keep = typeof t.meta?.keep === "string" && t.meta.keep ? t.meta.keep : "";
  let body = String(text);
  let keepOut = "";
  if (keep) {
    if (body === keep) {
      return assistResult(keep, { execution: true });
    }
    if (body.endsWith("\n\n" + keep)) {
      body = body.slice(0, body.length - keep.length - 2);
      keepOut = assistResult(keep, { execution: true });
    }
  }
  let bodyOut;
  if (t.meta?.invocation && !t.meta?.stub) {
    // Executed command or test run: preserve captured program stdout verbatim.
    const marker = name === "run" ? /\nCommand output(?: \(excerpt\))?\n/ : /\nUntrusted test output(?: \(excerpt\))?\n/;
    const hit = marker.exec(body);
    if (hit) {
      bodyOut = assistResult(body.slice(0, hit.index), { execution: true }) + body.slice(hit.index);
    } else if (t.meta?.failed) {
      // Failed without an output block (e.g. RUN.stopped): only rewrite the Solder summary line.
      const nl = body.indexOf("\n");
      bodyOut = nl < 0
        ? assistResult(body, { execution: true })
        : assistResult(body.slice(0, nl), { execution: true }) + body.slice(nl);
    } else {
      bodyOut = body;
    }
  } else {
    // Non-executed wrapper (declined, steered, unavailable, skipped) or trimmed stub: no program stdout present.
    bodyOut = assistResult(body, { execution: true });
  }
  return keepOut ? (bodyOut ? `${bodyOut}\n\n${keepOut}` : keepOut) : bodyOut;
}

/** Render a historical `ask_user` call as plain prose so Tool-to-Assist replay never teaches unavailable tool syntax. @param {any} call */
function askCallNote(call) {
  let q = "";
  try { q = normalizeQuestion(JSON.parse(call?.function?.arguments || "{}"))?.question || ""; } catch { /* ignore */ }
  return q ? `Clarifying question asked: ${q}` : "Clarifying question asked.";
}

/** Render a persisted `meta.ask` decision in plain first-person prose for Assist carry-over. @param {import("./asks.js").AskRecord} rec */
function askResultNote(rec) {
  const q = String(rec.question ?? "");
  if (rec.status === "answered") {
    const labels = (rec.selected || []).map((i) => rec.options[i]).filter(Boolean);
    const rawText = typeof rec.text === "string" ? rec.text : "";
    const hasText = rawText.length > 0;
    const parts = [...labels, ...(hasText ? [rawText] : [])];
    return `My answer to "${q}": ${parts.join(" · ")}`;
  }
  if (rec.status === "skipped") return `I skipped the clarifying question "${q}".`;
  if (rec.status === "cancelled") return `The clarifying question "${q}" was cancelled.`;
  return `The clarifying question "${q}" was interrupted before I answered.`;
}

/** A stored tool call as the ```tool block the model would have written. @param {any} call */
function requestBlock(call) {
  if (call?.function?.name === ASK_TOOL_NAME) return askCallNote(call);
  /** @type {Record<string, any>} */
  let args = {};
  try { args = JSON.parse(call.function.arguments || "{}"); } catch { /* shown as it was */ }
  return "```tool\n" + JSON.stringify({ tool: call.function.name, ...args }) + "\n```";
}

/**
 * @typedef {{role: "user" | "assistant", content: string, index: number, must?: boolean, short?: string, reduced?: string, keeps?: string[]}} Piece
 *   One stored message (a batch of results: one piece), as the Assist lane sends it. index: its place in the chat (-1:
 *   the recap). must: it stays in any carry-over (the recap, the request being worked on and what followed it from you).
 *   short: shorter, for an earlier turn (long write and edit texts left out, long results a stand-in). reduced: a batch
 *   cut to what it holds to keep (a skill, a folder's AGENTS.md, your note or message), each with its result's stand-in;
 *   keeps: those results' call ids.
 */

/** Earlier turns' results longer than this are a stand-in in a carry-over that's too long (as the Tool lane cuts them). */
const STUB_MIN_CHARS = 1_200;
/** Soft carry-over size (chars, ~20k tokens) past which earlier turns' raw results shorten to stand-ins to keep cold-start fast. */
const CARRY_SOFT_CHARS = 80_000;

/**
 * The stored chat as Assist pieces, in order.
 * @param {any} chat @param {(message: any, earlier?: boolean) => string} resultText a tool message as the model gets it
 *   (stand-ins for trimmed ones; earlier: from an earlier task) @param {number} current where the task in progress starts:
 *   messages before it are earlier turns @param {number} [from] the first message (0: the whole chat, after any recap)
 * @returns {Piece[]}
 */
function carryPieces(chat, resultText, current, from = 0) {
  /** @type {Piece[]} */
  const pieces = [];
  let start = from;
  if (chat.compaction && from <= chat.compaction.through) {
    pieces.push({ role: "user", content: TEXTS.compaction, index: -1, must: true }, { role: "assistant", content: chat.compaction.summary, index: -1, must: true });
    start = chat.compaction.through;
  }
  const messages = chat.messages;
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "user") {
      pieces.push({ role: "user", content: m.meta?.sent ?? m.content, index: i, must: i >= current });
    } else if (m.role === "assistant") {
      // The model's own words as it wrote them; a Tool-lane reply is shown with its calls as tool blocks.
      // Earlier write_file/edit_file calls stay whole: models copy the shape of earlier tool blocks and send
      // write_file without content if long arguments are stripped (SIM-005).
      const text = m.meta?.raw ?? [m.content, ...(m.tool_calls || []).map(requestBlock)].filter(Boolean).join("\n\n");
      if (!String(text).trim()) continue;
      pieces.push({ role: "assistant", content: text, index: i });
    } else if (m.role === "tool") {
      // Every tool message in a row is one batch: one user message, the closing line on the last result only.
      const at = i;
      const batch = [];
      while (i < messages.length && messages[i].role === "tool") batch.push(messages[i++]);
      i--;
      // Requests of the same reply that couldn't be used are said after the results, in place of the closing line.
      const unread = batch[batch.length - 1].meta?.unread;
      const label = (/** @type {any} */ t) => t.meta?.label || t.meta?.name || "that request";
      const one = (/** @type {any} */ t, /** @type {string} */ text, /** @type {boolean} */ closing) => {
        if (validRecord(t.meta?.ask)) {
          const note = askResultNote(t.meta.ask);
          const keepText = typeof t.meta?.keep === "string" && t.meta.keep.trim()
            ? assistResult(t.meta.keep)
            : t.meta?.steer ? assistResult(TEXTS.steer(t.meta.steer)) : "";
          const extra = keepText ? `\n\n${keepText}` : "";
          return note + extra + (closing ? `\n\n${ASSIST.resultClosing}` : "");
        }
        return resultMessage(label(t), assistToolResult(t, text), !!t.meta?.failed, closing);
      };
      const all = (/** @type {string[]} */ texts) => {
        const body = batch.map((t, n) => one(t, texts[n], n === batch.length - 1 && !unread)).join("\n\n");
        return unread ? `${body}\n\n${unread}` : body;
      };
      /** @type {Piece} */
      const piece = { role: "user", content: all(batch.map((t) => resultText(t))), index: at };
      const hasKeep = (/** @type {any} */ t) => !!(t.meta?.keep && String(t.content).endsWith(String(t.meta.keep)));
      const stubbable = (/** @type {any} */ t) => hasKeep(t) ? Math.max(0, String(t.content).length - String(t.meta.keep).length - 2) : String(t.content).length;
      if (at < current) {
        const short = all(batch.map((t) => {
          if (t.meta?.stub || stubbable(t) <= STUB_MIN_CHARS) return resultText(t, true);
          return TEXTS.stub(t.meta?.summary || label(t)) + (t.meta?.keep ? "\n\n" + t.meta.keep : "");
        }));
        if (short !== piece.content) piece.short = short;
      }
      const kept = batch.filter((t) => t.meta?.keep);
      if (kept.length) {
        piece.keeps = kept.map((t) => t.tool_call_id);
        piece.reduced = kept.map((t) => {
          const body = hasKeep(t) && stubbable(t) <= STUB_MIN_CHARS ? resultText(t, true) : TEXTS.stub(t.meta?.summary || label(t)) + "\n\n" + t.meta.keep;
          return one(t, body, false);
        }).join("\n\n");
      }
      pieces.push(piece);
    }
  }
  return pieces;
}

/**
 * The stored chat as Assist turns: user and assistant text only. A batch's tool messages become one user message.
 * @param {any} chat @param {(message: any, earlier?: boolean) => string} resultText a tool message as the model gets it (stand-ins for trimmed ones)
 * @param {number} [from] the first message to render (0: the whole chat, after any recap)
 * @returns {{role: "user" | "assistant", content: string}[]}
 */
function assistOutbound(chat, resultText, from = 0) {
  // Two user messages in a row (a typed message right after results, a resume note): joined, as a turn can't be
  // answered twice and the conversation goes user, assistant, user…
  return carryPieces(chat, resultText, 0, from).reduce((acc, m) => {
    const last = acc[acc.length - 1];
    if (last && last.role === "user" && m.role === "user") last.content += "\n\n" + m.content;
    else acc.push({ role: m.role, content: m.content });
    return acc;
  }, /** @type {{role: "user" | "assistant", content: string}[]} */ ([]));
}

/** Where the task in progress starts: the latest message you typed (a "carry on" belongs to the task before). @param {any} chat */
function taskStartOf(chat) {
  for (let index = chat.messages.length - 1; index >= 0; index--) {
    if (chat.messages[index].role === "user" && !chat.messages[index].meta?.resume) return index;
  }
  return 0;
}

// ================================================================ carrying a conversation over

/** A message that went out with the introduction or a setup note, without it (a carry-over says the setup once). @param {string} text */
function stripSetup(text) {
  const s = String(text);
  const at = s.indexOf(ASSIST.messageLead);
  if (s.startsWith(ASSIST.lead) && at >= 0) return s.slice(at + ASSIST.messageLead.length).replace(/^\s+/, "");
  if (s.startsWith(ASSIST.setupChangedLead)) {
    // The note ends ")" then a blank line, but so may a line of the setup it holds (your rules, AGENTS.md): the message
    // after it starts with its date and time, so the end that's followed by one is the note's. Else the first, as before.
    let end = -1;
    for (let at = s.indexOf(")\n\n"); at >= 0; at = s.indexOf(")\n\n", at + 1)) {
      if (end < 0) end = at;
      if (DATED.test(s.slice(at + 3, at + 64))) { end = at; break; }
    }
    if (end >= 0) return s.slice(end + 3);
  }
  return s;
}

/** How each of your messages starts: "(Wednesday, 4 November 2026, 14:05)" (prompt.js timeNote). */
const DATED = /^\([A-Z][a-z]+day, \d{1,2} [A-Z][a-z]+ \d{4}, \d{2}:\d{2}\)/;

/**
 * When the gateway doesn't hold the conversation (a switch from the Tool lane, a fork, compaction, a session that
 * ended, another Assist model, or no sessions at all): one user message with my setup, the conversation so far and
 * the newest message. When it's too long, earlier turns are shortened, then the oldest messages are left out (not those
 * that must stay), and where and how many is said (carryFit).
 * @param {string} setup ASSIST.setup(context) @param {{role: string, content: string}[]} rendered carryPieces(chat), or assistOutbound(chat)
 * @param {number} budget characters
 */
function carryOver(setup, rendered, budget) {
  return carryText(setup, carryFit(setup, rendered, budget));
}

/** The carry-over message, from how the conversation fits. @param {string} setup @param {ReturnType<typeof carryFit>} fit */
function carryText(setup, fit) {
  if (!fit.any) return [setup, ASSIST.messageLead, fit.newest].join("\n\n");
  return [setup, ASSIST.carryOverLead, ...fit.entries, ASSIST.carryOverEnd, fit.newest].join("\n\n");
}

// ================================================================ sessions: what goes out, and what the gateway holds

const crypto = require("node:crypto");

/** What the gateway saw of a stored message (the Assist rendering's inputs), as one line. @param {any} m */
function canonicalOf(m) {
  return JSON.stringify([m.role, m.role === "user" ? (m.meta?.sent ?? m.content) : m.role === "assistant" ? (m.meta?.raw ?? m.content) : m.content,
    m.tool_call_id || "", (m.tool_calls || []).map((/** @type {any} */ c) => [c.id, c.function.name, c.function.arguments])]);
}
/** @param {string} text */
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
/** A fingerprint for the log: never the session id or token itself. @param {string} text */
const fp = (text) => sha(String(text || "")).slice(0, 8);

/** @type {WeakMap<any[], {count: number, hashObj: any, digest: string, snaps: {m: any, role: any, body: any, tid: any, calls: any[] | null}[]}>} */
const _prefixHashCache = new WeakMap();

/** Snapshot the exact references canonicalOf(m) depends on for O(1) identity validation. @param {any} m */
function messageSnap(m) {
  const body = m.role === "user" ? (m.meta?.sent ?? m.content) : m.role === "assistant" ? (m.meta?.raw ?? m.content) : m.content;
  const tc = m.tool_calls;
  const calls = Array.isArray(tc) && tc.length ? tc.map((/** @type {any} */ c) => [c.id, c.function?.name, c.function?.arguments]) : null;
  return { m, role: m.role, body, tid: m.tool_call_id || "", calls };
}

/** @param {{m: any, role: any, body: any, tid: any, calls: any[] | null}} snap @param {any} m */
function snapMatches(snap, m) {
  if (snap.m !== m || snap.role !== m.role || snap.tid !== (m.tool_call_id || "")) return false;
  const body = m.role === "user" ? (m.meta?.sent ?? m.content) : m.role === "assistant" ? (m.meta?.raw ?? m.content) : m.content;
  if (snap.body !== body) return false;
  const tc = m.tool_calls;
  if (!snap.calls) return !(Array.isArray(tc) && tc.length);
  if (!Array.isArray(tc) || tc.length !== snap.calls.length) return false;
  for (let k = 0; k < tc.length; k++) {
    const sc = snap.calls[k];
    const c = tc[k];
    if (sc[0] !== c.id || sc[1] !== c.function?.name || sc[2] !== c.function?.arguments) return false;
  }
  return true;
}

/**
 * The first `count` stored messages, as one hash: any rewrite of them (compaction, a fork, a Tool-lane reply) shows.
 * Incrementally extends a cached SHA-256 state when earlier messages are untouched (bit-for-bit identical digest).
 * @param {any[]} messages @param {number} count
 */
function prefixHash(messages, count) {
  const cached = Array.isArray(messages) ? _prefixHashCache.get(messages) : null;
  if (cached && cached.count <= count) {
    let ok = true;
    for (let i = 0; i < cached.count; i++) {
      if (!snapMatches(cached.snaps[i], messages[i])) { ok = false; break; }
    }
    if (ok) {
      if (count === cached.count) return cached.digest;
      const hash = cached.hashObj.copy();
      const snaps = cached.snaps.slice();
      for (let i = cached.count; i < count; i++) {
        hash.update(canonicalOf(messages[i]) + "\n");
        snaps.push(messageSnap(messages[i]));
      }
      const nextState = hash.copy();
      const digest = hash.digest("hex");
      _prefixHashCache.set(messages, { count, hashObj: nextState, digest, snaps });
      return digest;
    }
  }
  const hash = crypto.createHash("sha256");
  const snaps = [];
  for (let i = 0; i < count; i++) {
    hash.update(canonicalOf(messages[i]) + "\n");
    snaps.push(messageSnap(messages[i]));
  }
  const nextState = hash.copy();
  const digest = hash.digest("hex");
  if (Array.isArray(messages)) _prefixHashCache.set(messages, { count, hashObj: nextState, digest, snaps });
  return digest;
}

/**
 * Whether this model's session still holds the chat as stored, up to where it last answered: the same model, not lost,
 * nothing it saw rewritten (compaction, an edited or removed message), and no finished reply since that the gateway
 * never saw (the Tool lane answered in between). A partial one (a reply that failed partway) doesn't count: it's left
 * out of what's sent. Whether sessions are on at all is for the caller. @param {any} chat @param {string} model
 */
function sessionHolds(chat, model, memory = "") {
  const record = chat.assist;
  if ((record?.memory || "") !== memory) return false;
  if (!record?.fields || record.lost || record.model !== model || !(record.held <= chat.messages.length)) return false;
  if (prefixHash(chat.messages, record.held) !== record.heldHash) return false;
  return !chat.messages.slice(record.held).some((/** @type {any} */ m) => m.role === "assistant" && !m.meta?.incomplete);
}

/**
 * How an Assist request goes, for the chat as stored (ending with something to answer: your message, or results).
 * - "stateful": the gateway's session holds everything before the new user-side messages: only those go, as one.
 * - "fresh": nothing came before: the introduction and the message, with no session (one comes back).
 * - "carry_over": there's history the gateway doesn't hold (a switch from the Tool lane, a fork, compaction, a
 *   session that ended, another Assist model, or no sessions configured): all of it goes in one user message.
 * @param {any} chat @param {string} model @param {{assistSessionBlock?: string, compactAt: number}} settings
 * @param {any} context the setup's facts (workspace, instructions, rules, docs) @param {(message: any, earlier?: boolean) => string} resultText
 * @returns {{kind: "stateful" | "fresh" | "carry_over", messages: {role: "user", content: string}[], session: {block: string, fields: Record<string, string>} | null, setup: string, single: any,
 *   left?: number, leftOut?: string[]}} left, leftOut: a carry-over's (carryFit)
 */
function sessionPlan(chat, model, settings, context, resultText, memory = "") {
  const record = chat.assist;
  const block = String(settings.assistSessionBlock || "").trim();
  const setup = ASSIST.setup(context);
  const told = sha(setup);
  if (block && sessionHolds(chat, model, memory)) {
    const after = chat.messages.slice(record.held);
    // Only what's new goes: a partial reply (one that failed partway) is left out.
    if (after.some((/** @type {any} */ m) => m.role !== "assistant")) {
      const fresh = { ...chat, compaction: null, messages: after.filter((/** @type {any} */ m) => m.role !== "assistant") };
      let text = assistOutbound(fresh, resultText).filter((m) => m.role === "user").map((m) => m.content).join("\n\n");
      if (record.told !== told) text = ASSIST.setupChanged(setup) + "\n\n" + text;
      const users = fresh.messages.filter((/** @type {any} */ m) => m.role === "user");
      return { kind: "stateful", messages: [{ role: "user", content: text }], session: { block, fields: record.fields }, setup,
        single: users.length === 1 && fresh.messages.length === 1 ? users[0] : null };
    }
  }
  const rendered = assistOutbound(chat, resultText);
  if (rendered.length === 1 && !chat.compaction && rendered[0].role === "user") {
    const only = chat.messages.filter((/** @type {any} */ m) => m.role === "user");
    const content = rendered[0].content.startsWith(ASSIST.lead) ? rendered[0].content : setup + "\n\n" + ASSIST.messageLead + "\n\n" + rendered[0].content;
    return { kind: "fresh", messages: [{ role: "user", content }], session: null, setup, single: only.length === 1 ? only[0] : null };
  }
  const fit = carryFit(setup, carryPieces(chat, resultText, taskStartOf(chat)), carryBudget(settings));
  return { kind: "carry_over", messages: [{ role: "user", content: carryText(setup, fit) }], session: null, setup, single: null, left: fit.left, leftOut: fit.leftOut };
}

/**
 * How a conversation fits a carry-over. The newest messages from you (the last pieces, your message or results) always
 * go. When the whole is over the budget: first earlier turns are shortened, oldest first (their long write and edit
 * texts left out, as the Tool lane leaves them out, and long results a stand-in); then the oldest messages are left out,
 * but never one that must stay (the recap, the request being worked on and what you said after it), and a batch that
 * holds something to keep (a skill, a folder's AGENTS.md, your note or message) keeps that with its result's stand-in;
 * last, if that's still too long, those kept texts go too, oldest first, and leftOut names their results (a skill left
 * out can then be read again). It used to keep the newest messages that fit in a row, so a task's long results could
 * push out the request itself, while room shortening would have made went unused.
 * @param {string} setup @param {{role: string, content: string, index?: number, must?: boolean, short?: string, reduced?: string, keeps?: string[]}[]} rendered
 *   carryPieces(chat), or assistOutbound(chat) (nothing marked: the oldest simply go first) @param {number} budget characters
 * @returns {{entries: string[], newest: string, any: boolean, left: number, chars: number, first: boolean, leftOut: string[]}}
 *   entries: the conversation as written out, notes of what's left out in their places; any: there's a conversation
 *   before the newest; left: how many messages are left out or cut to what they keep; chars: how long the whole would
 *   be; first: the chat's first message is among those left out
 */
function carryFit(setup, rendered, budget) {
  let cut = rendered.length;
  while (cut > 0 && rendered[cut - 1].role === "user") cut--;
  const newest = stripSetup(rendered.slice(cut).map((m) => m.content).join("\n\n"));
  const history = rendered.slice(0, cut);
  /** @typedef {"full" | "short" | "reduced" | "out"} Mode */
  const textOf = (/** @type {any} */ m, /** @type {Mode} */ mode) =>
    mode === "out" ? "" : stripSetup(mode === "short" ? m.short ?? m.content : mode === "reduced" ? m.reduced : m.content).trim();
  const sizeOf = (/** @type {any} */ m, /** @type {Mode} */ mode) => mode === "out" ? 0 : textOf(m, mode).length + 6; // "Me:\n", the blank line after
  /** @type {Mode[]} */
  const modes = history.map(() => "full");
  const sizes = history.map((m) => sizeOf(m, "full"));
  const base = setup.length + ASSIST.carryOverLead.length + ASSIST.carryOverEnd.length + newest.length + 200;
  let used = base + sizes.reduce((sum, size) => sum + size, 0);
  const chars = used;
  const note = ASSIST.carryOverLeftOut(1000).length + 2;
  const over = () => used + modes.filter((mode, i) => mode === "out" && modes[i - 1] !== "out").length * note > budget;
  const set = (/** @type {number} */ i, /** @type {Mode} */ mode) => {
    const size = sizeOf(history[i], mode);
    used += size - sizes[i];
    sizes[i] = size;
    modes[i] = mode;
  };
  // Past CARRY_SOFT_CHARS (~20k tokens), shorten earlier turns' raw tool results first (never dropping turns or current-task reads)
  // so 502 recoveries and cold lane switches stay fast instead of sending huge cold-start payloads.
  const soft = Math.min(budget, CARRY_SOFT_CHARS);
  for (let i = 0; i < history.length && used > soft; i++) if (history[i].short !== undefined) set(i, "short");
  for (let i = 0; i < history.length && over(); i++) if (!history[i].must) set(i, history[i].reduced ? "reduced" : "out");
  /** @type {string[]} */
  const leftOut = [];
  for (let i = 0; i < history.length && over(); i++) {
    if (modes[i] === "reduced") { set(i, "out"); leftOut.push(...(history[i].keeps || [])); }
  }
  /** @type {string[]} */
  const entries = [];
  let run = 0;
  let joinable = false;
  history.forEach((m, i) => {
    if (modes[i] === "out") { run++; joinable = false; return; }
    if (run) { entries.push(ASSIST.carryOverLeftOut(run)); run = 0; }
    const text = textOf(m, modes[i]);
    // Your messages in a row are one turn, as assistOutbound joins them.
    if (joinable && m.role === "user") entries[entries.length - 1] += "\n\n" + text;
    else entries.push((m.role === "user" ? "Me" : "You") + ":\n" + text);
    joinable = m.role === "user";
  });
  if (run) entries.push(ASSIST.carryOverLeftOut(run));
  const left = modes.filter((mode) => mode === "out" || mode === "reduced").length;
  const first = history.some((m, i) => (m.index ?? i) === 0 && modes[i] === "out");
  return { entries, newest, any: history.length > 0, left, chars, used, first, leftOut };
}

/**
 * How a chat would carry over to this Assist model (null when its session already holds the chat, or there's no
 * history yet). Includes both total tokens (setup + history) and historyTokens (beyond setup, what drives cold-start
 * bootstrap latency).
 * @param {any} chat @param {string} model @param {{assistSessionBlock?: string, assistCarryTokens?: number}} settings
 * @param {any} context the setup's facts @param {(message: any) => string} resultText
 * @returns {{tokens: number, historyTokens: number, budget: number, left: number, first: boolean} | null}
 */
function carryEstimate(chat, model, settings, context, resultText) {
  if (String(settings.assistSessionBlock || "").trim() && sessionHolds(chat, model)) return null;
  // What would go, as sessionPlan would carry it over: the conversation (all of it earlier turns by then), then your next
  // message (not typed yet: it's the small part).
  const pieces = [...carryPieces(chat, resultText, chat.messages.length), { role: "user", content: "", index: chat.messages.length, must: true }];
  if (pieces.length < 2) return null;
  const budget = carryBudget(/** @type {any} */ (settings));
  const setup = ASSIST.setup(context);
  const fit = carryFit(setup, pieces, budget);
  const actual = fit.left ? fit.chars : fit.used;
  const historyTokens = Math.ceil(Math.max(0, fit.used - setup.length) / 4);
  return { tokens: Math.ceil(actual / 4), historyTokens, budget: Math.floor(budget / 4), left: fit.left, first: !chat.compaction && fit.first };
}

/**
 * Whether a chat would lose its start if it went to this Assist model now: the conversation as it would be carried
 * over (a session belongs to the model that holds it, so another model starts with nothing), against the carry-over
 * budget. Null when nothing would be left out: it fits, or that model's session already holds the chat.
 * @param {any} chat @param {string} model @param {{assistSessionBlock?: string, assistCarryTokens?: number}} settings
 * @param {any} context the setup's facts @param {(message: any) => string} resultText
 * @returns {{tokens: number, budget: number, left: number, first: boolean} | null} first: the chat's first message is
 *   among those left out (no summary stands in for it)
 */
function wouldLeaveOut(chat, model, settings, context, resultText) {
  const est = carryEstimate(chat, model, settings, context, resultText);
  if (!est || !est.left) return null;
  return { tokens: est.tokens, budget: est.budget, left: est.left, first: est.first };
}

/** What a carry-over holds when the setting doesn't say: tokens, at about four characters each. */
const CARRY_TOKENS = 200_000;

/**
 * How much of the conversation a carry-over takes, in characters: the Assist carry-over setting (in tokens, at about
 * four characters each). It follows what the Assist models can hold, not Compact at, which is about what Tool models
 * cost. @param {{assistCarryTokens?: number}} settings
 */
function carryBudget(settings) {
  const tokens = Number(settings.assistCarryTokens);
  return Math.floor((Number.isFinite(tokens) && tokens >= 1 ? tokens : CARRY_TOKENS) * 4);
}

/**
 * After a reply: the session it came back with (or the one it continued) now holds everything stored so far, the
 * reply included. Returns what happened, for the log (fingerprints and ages only).
 * @param {any} chat @param {string} model @param {{kind: string, setup: string}} plan @param {{session?: {fields: Record<string, string>} | null}} reply
 * @param {(fields: Record<string, string>) => string} sessionId @returns {string}
 */
function holdSession(chat, model, plan, reply, sessionId) {
  const old = chat.assist || {};
  const now = Date.now();
  const held = { held: chat.messages.length, heldHash: prefixHash(chat.messages, chat.messages.length), told: sha(plan.setup), usedAt: now, model };
  // The results whose kept text (a skill) a carry-over left out: the model hasn't got them, so reading one again isn't
  // "already in this chat". A session that carries on keeps the list of the carry-over it started from.
  /** @type {string[]} */
  const leftOut = plan.kind === "carry_over" ? (/** @type {any} */ (plan).leftOut || []) : plan.kind === "stateful" ? (old.leftOut || []) : [];
  const keep = leftOut.length ? { leftOut } : {};
  if (!reply.session) {
    // No session in the answer: the one sent still holds it (stateful), or there's none (fresh, carry-over).
    if (plan.kind === "stateful") { chat.assist = { ...old, ...held }; return `continued ${fp(sessionId(old.fields || {}))}`; }
    chat.assist = { lost: true, why: "none", since: now, ...keep };
    return "no session";
  }
  const id = sessionId(reply.session.fields);
  const same = !!old.fields && sessionId(old.fields) === id;
  chat.assist = { fields: reply.session.fields, startedAt: same ? old.startedAt : now, ...held, ...keep };
  if (plan.kind === "stateful" && !same) return `replaced ${fp(sessionId(old.fields || {}))} by ${fp(id)} after ${Math.round((now - (old.startedAt || now)) / 60000)} min`;
  return same ? `continued ${fp(id)}, ${Math.round((now - (old.startedAt || now)) / 60000)} min old` : `started ${fp(id)} (${plan.kind})`;
}

/**
 * A request sent in the session whose reply was cut off partway (the cut reply is stored at `count`): the session was
 * sent everything before it, so it holds that, and a carry-on sends only what's new. It used to send the results the
 * session already had again. @param {any} chat @param {{kind: string, setup: string}} plan @param {number} count
 */
function heldThroughCut(chat, plan, count) {
  const record = chat.assist;
  if (plan.kind !== "stateful" || !record?.fields || record.lost) return;
  chat.assist = { ...record, held: count, heldHash: prefixHash(chat.messages, count), told: sha(plan.setup), usedAt: Date.now() };
}

/**
 * A request sent in the session and stopped once it may have arrived (handed to the connection, or words of the reply
 * came back): whether the session kept it, and the words, can't be told, and sending it again in the session would say
 * it twice. The session is given up, so the next request (when you ask: nothing goes by itself after a Stop) carries
 * the conversation over. Stopped before it left, the session is as it was. @param {any} chat @param {{kind: string}} plan
 */
function stoppedInSession(chat, plan) {
  const record = chat.assist;
  if (plan.kind !== "stateful" || !record?.fields || record.lost) return;
  chat.assist = { lost: true, why: "stopped", since: Date.now() };
}

/** JSON with object keys in order at every level, to tell two requests apart. @param {any} value @returns {string} */
function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  return JSON.stringify(value);
}

module.exports = { findRequests, parseReply, promisesAction, visibleText, draftingRequests, ALIASES, decode, salvage, pathsAsWritten, canonical, fence, resultMessage, requestBlock,
  assistOutbound, carryPieces, carryOver, carryFit, carryEstimate, wouldLeaveOut, stripSetup, sessionPlan, holdSession, heldThroughCut, stoppedInSession, prefixHash, canonicalOf, carryBudget, fp,
  assistResult };
