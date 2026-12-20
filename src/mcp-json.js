// @ts-check
"use strict";
/**
 * MCP strict input (plan B3.2), defined once, before any normalisation. Solder's own tokenizer reads a wrapper's raw
 * argument text: RFC 8259 grammar, whitespace only between tokens, no lone surrogates (literal or escaped), keys unique
 * at every depth after unescaping, bounded numbers. JSON.parse never runs first, and a JS number never appears: each
 * number keeps its written form (integer or decimal) with only its spelling normalised.
 *
 * From the tree it makes one canonical form, frozen, used for display, the ticket, comparison and the body sent; the
 * display text, with invisible and direction characters shown as \uXXXX and marked; and the identity key, the same
 * across key order and across 1 and 1.0.
 *
 * No vscode here: tested under plain node.
 */
const crypto = require("node:crypto");
const { MCP, TEXTS } = require("./prompt.js");

const LIMITS = Object.freeze({
  /** A wrapper's whole raw text: the most read at all (the arguments' own limit is below). */
  rawBytes: 64 * 1024,
  /** mcp_call's arguments, as received. */
  argumentsBytes: 32 * 1024,
  argumentsDepth: 24,
  numberChars: 64,
  integerDigits: 40,
  exponent: 400,
  bodyBytes: 32 * 1024,
  displayBytes: 64 * 1024,
  serverChars: 32,
  queryChars: 256,
  nameChars: 128,
});

/** The deepest the tokenizer goes: the wrapper's own object, then the arguments' 24 levels. */
const MAX_DEPTH = LIMITS.argumentsDepth + 1;

/**
 * Why a text was refused, as a code the decoder maps to a fixed text: syntax, surrogate, duplicate, number, depth,
 * size, nul. Never a parser message: those are never shown or sent.
 */
class Problem extends Error {
  /** @param {string} code */
  constructor(code) { super(code); this.code = code; }
}

/**
 * @typedef {{type: "object", entries: [string, Node][]} | {type: "array", items: Node[]} | {type: "string", value: string}
 *   | {type: "number", form: "integer" | "decimal", sign: -1 | 0 | 1, digits: string, exponent: number, text: string}
 *   | {type: "boolean", value: boolean} | {type: "null"}} Node
 */

const NUMBER = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?)([0-9]+))?$/;

/**
 * A number's written text as its canonical value, or null when it's past a bound. The written form is kept: integer
 * (no "." or "e") or decimal. An integer is its digits without leading zeros, -0 as 0, at most 40 digits. A decimal
 * loses leading and trailing zeros and is written I.F (at least one fraction digit) while its adjusted exponent is
 * within ±20, else D.Fe±N; an exponent past 400 is refused. sign, digits and exponent are the value itself, the same
 * for 1 and 1.0 (the identity key's): digits without leading or trailing zeros ("0" for zero, signed 0).
 * @param {string} text @returns {(Node & {type: "number"}) | null}
 */
function canonicalNumber(text) {
  if (typeof text !== "string" || text.length > LIMITS.numberChars) return null;
  const match = NUMBER.exec(text);
  if (!match) return null;
  const [, minus, whole, fraction = "", expSign = "", expDigits] = match;
  const integer = match[3] === undefined && expDigits === undefined;
  if (integer && whole.length > LIMITS.integerDigits) return null;
  let exponent = 0;
  if (expDigits !== undefined) {
    const stripped = expDigits.replace(/^0+/, "") || "0";
    if (stripped.length > 3 || Number(stripped) > LIMITS.exponent) return null;
    exponent = (expSign === "-" ? -1 : 1) * Number(stripped);
  }
  let digits = (whole + fraction).replace(/^0+/, "");
  exponent -= fraction.length;
  if (!digits) {
    return Object.freeze({ type: "number", form: integer ? "integer" : "decimal", sign: 0, digits: "0", exponent: 0, text: integer ? "0" : "0.0" });
  }
  const trailing = digits.length - digits.replace(/0+$/, "").length;
  digits = digits.slice(0, digits.length - trailing);
  exponent += trailing;
  const sign = minus ? -1 : 1;
  const adjusted = exponent + digits.length - 1;
  if (!integer && Math.abs(adjusted) > LIMITS.exponent) return null;
  let out;
  if (integer) out = (minus ? "-" : "") + whole;
  else if (adjusted >= -20 && adjusted <= 20) {
    let head, tail;
    if (exponent >= 0) { head = digits + "0".repeat(exponent); tail = "0"; }
    else if (digits.length > -exponent) { head = digits.slice(0, digits.length + exponent); tail = digits.slice(digits.length + exponent); }
    else { head = "0"; tail = "0".repeat(-exponent - digits.length) + digits; }
    out = (minus ? "-" : "") + head + "." + tail;
  } else {
    out = (minus ? "-" : "") + digits[0] + "." + (digits.slice(1) || "0") + "e" + (adjusted < 0 ? "-" : "+") + Math.abs(adjusted);
  }
  return Object.freeze({ type: "number", form: integer ? "integer" : "decimal", sign, digits, exponent, text: out });
}

/**
 * The tree of a JSON text, every node frozen. Throws a Problem. `spans` (optional) gets each value node's place in
 * the text, so a caller can measure what arrived for one of them.
 * @param {string} text @param {Map<Node, [number, number]>} [spans] @returns {Node}
 */
function tokenize(text, spans) {
  if (typeof text !== "string") throw new Problem("syntax");
  let at = 0;
  const space = () => {
    while (at < text.length) {
      const c = text.charCodeAt(at);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) at++;
      else break;
    }
  };
  /** @param {number} depth @returns {Node} */
  const value = (depth) => {
    space();
    const start = at;
    const c = text[at];
    /** @type {Node} */
    let node;
    if (c === "{") node = object(depth + 1);
    else if (c === "[") node = array(depth + 1);
    else if (c === "\"") node = Object.freeze({ type: "string", value: string() });
    else if (c === "t" && text.startsWith("true", at)) { at += 4; node = Object.freeze({ type: "boolean", value: true }); }
    else if (c === "f" && text.startsWith("false", at)) { at += 5; node = Object.freeze({ type: "boolean", value: false }); }
    else if (c === "n" && text.startsWith("null", at)) { at += 4; node = Object.freeze({ type: "null" }); }
    else if (c === "-" || (c >= "0" && c <= "9")) node = number();
    else throw new Problem("syntax");
    spans?.set(node, [start, at]);
    return node;
  };
  /** @param {number} depth */
  const object = (depth) => {
    if (depth > MAX_DEPTH) throw new Problem("depth");
    at++;
    /** @type {[string, Node][]} */
    const entries = [];
    const keys = new Set();
    space();
    if (text[at] === "}") { at++; return Object.freeze({ type: "object", entries: Object.freeze(entries) }); }
    for (;;) {
      space();
      if (text[at] !== "\"") throw new Problem("syntax");
      const key = string();
      if (keys.has(key)) throw new Problem("duplicate");
      keys.add(key);
      space();
      if (text[at] !== ":") throw new Problem("syntax");
      at++;
      entries.push(Object.freeze([key, value(depth)]));
      space();
      if (text[at] === ",") { at++; continue; }
      if (text[at] === "}") { at++; break; }
      throw new Problem("syntax");
    }
    return Object.freeze({ type: "object", entries: Object.freeze(entries) });
  };
  /** @param {number} depth */
  const array = (depth) => {
    if (depth > MAX_DEPTH) throw new Problem("depth");
    at++;
    /** @type {Node[]} */
    const items = [];
    space();
    if (text[at] === "]") { at++; return Object.freeze({ type: "array", items: Object.freeze(items) }); }
    for (;;) {
      items.push(value(depth));
      space();
      if (text[at] === ",") { at++; continue; }
      if (text[at] === "]") { at++; break; }
      throw new Problem("syntax");
    }
    return Object.freeze({ type: "array", items: Object.freeze(items) });
  };
  const hex = () => {
    const four = text.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(four)) throw new Problem("syntax");
    at += 4;
    return parseInt(four, 16);
  };
  const string = () => {
    at++; // the opening quote
    let out = "";
    for (;;) {
      if (at >= text.length) throw new Problem("syntax");
      const code = text.charCodeAt(at);
      if (code === 0x22) { at++; return out; }
      if (code < 0x20) throw new Problem("syntax");
      if (code === 0x5c) {
        const next = text[at + 1];
        at += 2;
        if (next === "u") {
          const unit = hex();
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (text[at] !== "\\" || text[at + 1] !== "u") throw new Problem("surrogate");
            at += 2;
            const low = hex();
            if (low < 0xdc00 || low > 0xdfff) throw new Problem("surrogate");
            out += String.fromCharCode(unit, low);
          } else if (unit >= 0xdc00 && unit <= 0xdfff) throw new Problem("surrogate");
          else out += String.fromCharCode(unit);
          continue;
        }
        const short = /** @type {Record<string, string>} */ ({ "\"": "\"", "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" })[next ?? ""];
        if (short === undefined) throw new Problem("syntax");
        out += short;
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = text.charCodeAt(at + 1);
        if (!(low >= 0xdc00 && low <= 0xdfff)) throw new Problem("surrogate");
        out += text[at] + text[at + 1];
        at += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) throw new Problem("surrogate");
      out += text[at];
      at++;
    }
  };
  const number = () => {
    const match = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
    match.lastIndex = at;
    const found = match.exec(text);
    if (!found) throw new Problem("syntax");
    // A digit, "." or "e" straight after is a malformed number (01, 1., 1e), not two tokens.
    const after = text[at + found[0].length];
    if (after !== undefined && /[0-9.eE+-]/.test(after)) throw new Problem("syntax");
    at += found[0].length;
    const node = canonicalNumber(found[0]);
    if (!node) throw new Problem("number");
    return node;
  };
  const root = value(0);
  space();
  if (at !== text.length) throw new Problem("syntax");
  return root;
}

/** How deep a node goes: an object or array counts one, its contents more. @param {Node} node @returns {number} */
function depthOf(node) {
  if (node.type === "object") return 1 + Math.max(0, ...node.entries.map(([, inner]) => depthOf(inner)));
  if (node.type === "array") return 1 + Math.max(0, ...node.items.map(depthOf));
  return 0;
}

/** A string as the canonical form writes it: ", \ and controls below U+0020 escaped, everything else as it is. @param {string} value */
function quote(value) {
  let out = "\"";
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0x22) out += "\\\"";
    else if (c === 0x5c) out += "\\\\";
    else if (c < 0x20) {
      const short = /** @type {Record<number, string>} */ ({ 8: "\\b", 12: "\\f", 10: "\\n", 13: "\\r", 9: "\\t" })[c];
      out += short ?? "\\u00" + c.toString(16).padStart(2, "0");
    } else out += value[i];
  }
  return out + "\"";
}

/** The canonical text of a node: compact, the model's key order, canonical numbers. @param {Node} node @returns {string} */
function canonicalText(node) {
  switch (node.type) {
    case "object": return "{" + node.entries.map(([key, inner]) => quote(key) + ":" + canonicalText(inner)).join(",") + "}";
    case "array": return "[" + node.items.map(canonicalText).join(",") + "]";
    case "string": return quote(node.value);
    case "number": return node.text;
    case "boolean": return node.value ? "true" : "false";
    default: return "null";
  }
}

/**
 * Code points shown as escapes on the card: anything a reader can't see or that changes direction (security review
 * S5, wider than the plan's B3.2 list): default-ignorable, bidi controls, controls and format characters, private
 * use, unassigned, line and paragraph separators, noncharacters, variation selectors, and every space but U+0020.
 */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Noncharacter_Code_Point}\p{Variation_Selector}\p{Zs}]/u;

/** Whether a character (one code point) is shown as escapes. @param {string} character */
function hidden(character) {
  return character !== " " && HIDDEN.test(character);
}

/**
 * The display text of a canonical text: the same, with hidden characters written as JSON escapes (\uXXXX; a pair of
 * them beyond the basic plane), walked by code point, and where each such character's escapes are (start and end in
 * the display text, one mark a character), for showing them in a distinct style.
 * @param {string} canonical @returns {{text: string, marks: [number, number][]}}
 */
function displayOf(canonical) {
  let text = "";
  /** @type {[number, number][]} */
  const marks = [];
  for (const character of canonical) {
    if (hidden(character)) {
      let escape = "";
      for (let unit = 0; unit < character.length; unit++) escape += "\\u" + character.charCodeAt(unit).toString(16).toUpperCase().padStart(4, "0");
      marks.push([text.length, text.length + escape.length]);
      text += escape;
    } else text += character;
  }
  return { text, marks };
}

/** A node as the identity key sees it: keys sorted at every depth, numbers by value whatever their form. @param {Node} node @returns {any} */
function identityTree(node) {
  switch (node.type) {
    case "object": return ["o", node.entries.map(([key, inner]) => [key, identityTree(inner)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)];
    case "array": return ["a", node.items.map(identityTree)];
    case "string": return ["s", node.value];
    case "number": return ["n", node.sign, node.digits, node.exponent];
    case "boolean": return ["b", node.value];
    default: return ["z"];
  }
}

/** SHA-256 of [server, tool, tree]. @param {string} server @param {string} tool @param {Node} tree */
function identityKey(server, tool, tree) {
  return crypto.createHash("sha256").update(JSON.stringify([server, tool, identityTree(tree)]), "utf8").digest("hex");
}

/** Fixed parts of Solder's stand-ins for text left out of a chat, from the texts themselves, so they can't drift. */
const STAND_INS = (() => {
  const mark = "\u0001";
  const parts = [TEXTS.stub(mark), TEXTS.superseded(mark), TEXTS.writtenOver(mark)].flatMap((text) => text.split(mark));
  const cut = TEXTS.resultCut(1234567).split("1,234,567");
  return [...new Set([...parts, ...cut, TEXTS.argumentsLeftOut].map((part) => part.trim()).filter((part) => part.length >= 10))];
})();

/**
 * Whether a string holds one of Solder's stand-ins for text it left out (a trimmed or cut result, a call's long text),
 * which a model may copy from the history as if it were the text. @param {string} text
 */
function standIn(text) {
  return STAND_INS.some((part) => text.includes(part)) || /\[Solder: [\d,.]+ lines?, left out of this copy of the chat\b/.test(text);
}

/** Whether any string in a tree, keys included, holds NUL or a stand-in. @param {Node} node @returns {boolean} */
function tainted(node) {
  if (node.type === "string") return node.value.includes("\u0000") || standIn(node.value);
  if (node.type === "object") return node.entries.some(([key, inner]) => key.includes("\u0000") || standIn(key) || tainted(inner));
  if (node.type === "array") return node.items.some(tainted);
  return false;
}

const SERVER_ID = /^[A-Za-z0-9._-]+$/;
const TOOL_NAME = /^[A-Za-z0-9._-]+$/;
/** Characters, as code points. @param {string} text */
const chars = (text) => [...text].length;

/** The keys each wrapper takes: required and optional. */
const KEYS = Object.freeze({
  mcp_tools: { required: [], optional: ["server", "query", "name"] },
  mcp_call: { required: ["server", "name", "arguments"], optional: [] },
});

/**
 * One wrapper call's raw argument text, decoded strictly. A refusal carries the fixed text the model is told.
 * - mcp_tools: args {server?, query?, name?}; body and display of the whole object.
 * - mcp_call: args {server, name}; body and display of the arguments object; key its identity.
 * @param {string} name the wrapper @param {unknown} raw what arrived as function.arguments
 * @param {{nonText: boolean}} flags nonText: a fragment of the arguments wasn't a string (sticky, from the gateway)
 * A refusal's `code` says where it was found: the tokenizer's own code (syntax, surrogate, duplicate, number,
 * depth) when the text didn't tokenize, so the engine can tell text that isn't JSON at all without parsing it again;
 * "check" for every later check.
 * @returns {{ok: true, args: Readonly<Record<string, string>>, body: string, display: Readonly<{text: string, marks: [number, number][]}>, key: string, tree: Node}
 *   | {ok: false, problem: string, code: string}}
 */
function decodeWrapper(name, raw, { nonText }) {
  const fail = (/** @type {string} */ problem, code = "check") => /** @type {{ok: false, problem: string, code: string}} */ ({ ok: false, problem, code });
  if (!Object.hasOwn(KEYS, name)) return fail(MCP.unknownTool);
  if (nonText || typeof raw !== "string") return fail(MCP.objectForm);
  if (Buffer.byteLength(raw, "utf8") > LIMITS.rawBytes) return fail(MCP.limits);
  /** @type {Map<Node, [number, number]>} */
  const spans = new Map();
  /** @type {Node} */
  let root;
  try { root = tokenize(raw, spans); } catch (error) {
    const code = error instanceof Problem ? error.code : "syntax";
    return fail(code === "depth" ? MCP.limits : MCP.complete, code);
  }
  if (root.type !== "object") return fail(MCP.complete);
  const { required, optional } = KEYS[/** @type {keyof typeof KEYS} */ (name)];
  const given = new Map(root.entries);
  if (required.some((key) => !given.has(key)) || [...given.keys()].some((key) => !required.includes(key) && !optional.includes(key))) {
    return fail(MCP.names(name));
  }
  /** @type {Record<string, string>} */
  const args = {};
  const limits = /** @type {Record<string, [number, RegExp | null]>} */ ({
    server: [LIMITS.serverChars, SERVER_ID], query: [LIMITS.queryChars, null], name: [LIMITS.nameChars, TOOL_NAME] });
  for (const key of ["server", "name", "query"]) {
    const node = given.get(key);
    if (!node) continue;
    if (node.type !== "string" || !node.value.trim()) return fail(MCP.text(name, key));
    const [most, form] = limits[key];
    if (chars(node.value) > most || (form && !form.test(node.value))) return fail(MCP.text(name, key));
    args[key] = node.value;
  }
  if (name === "mcp_tools" && args.name !== undefined && (args.server === undefined || args.query !== undefined)) return fail(MCP.names(name));
  let tree = root;
  if (name === "mcp_call") {
    tree = /** @type {Node} */ (given.get("arguments"));
    if (tree.type !== "object") return fail(MCP.argumentsObject);
    const [start, end] = /** @type {[number, number]} */ (spans.get(tree));
    if (depthOf(tree) > LIMITS.argumentsDepth || Buffer.byteLength(raw.slice(start, end), "utf8") > LIMITS.argumentsBytes) return fail(MCP.limits);
  }
  if (tainted(root)) return fail(MCP.complete);
  const body = canonicalText(tree);
  const display = displayOf(body);
  if (Buffer.byteLength(body, "utf8") > LIMITS.bodyBytes || Buffer.byteLength(display.text, "utf8") > LIMITS.displayBytes) return fail(MCP.limits);
  for (const mark of display.marks) Object.freeze(mark);
  Object.freeze(display.marks);
  return Object.freeze({ ok: /** @type {true} */ (true), args: Object.freeze(args), body, display: Object.freeze(display),
    key: identityKey(args.server ?? "", name === "mcp_call" ? args.name : name, tree), tree });
}

module.exports = { decodeWrapper, tokenize, canonicalNumber, canonicalText, displayOf, identityKey, identityTree, standIn, depthOf, Problem, LIMITS, KEYS };
