// @ts-check
"use strict";
// MCP stage 1a, strict input (plan B3.2): Solder's own tokenizer over the raw argument text, one canonical form, display
// escaping and the identity key. JSON.parse never runs first.
const test = require("node:test");
const assert = require("node:assert/strict");
const { decodeWrapper, tokenize, canonicalNumber, canonicalText, displayOf, identityKey, standIn, LIMITS } = require("../src/mcp-json.js");
const { MCP, TEXTS } = require("../src/prompt.js");

const call = (/** @type {string} */ args) => `{"server":"s1","name":"echo","arguments":${args}}`;
const ok = (/** @type {string} */ name, /** @type {string} */ raw) => {
  const out = decodeWrapper(name, raw, { nonText: false });
  assert.ok(out.ok, `${raw.slice(0, 80)}: ${/** @type {any} */ (out).problem}`);
  return /** @type {any} */ (out);
};
const refused = (/** @type {string} */ name, /** @type {string} */ raw, /** @type {string} */ problem) => {
  const out = /** @type {any} */ (decodeWrapper(name, raw, { nonText: false }));
  assert.equal(out.ok, false, `${raw.slice(0, 80)} should be refused`);
  assert.equal(out.problem, problem, raw.slice(0, 80));
};

/** An object nested `depth` levels deep (the outermost is level 1), with `inner` at the bottom. */
const nested = (/** @type {number} */ depth, inner = "1") => "{\"a\":".repeat(depth - 1) + `{"b":${inner}}` + "}".repeat(depth - 1);

// ------------------------------------------------------------------------------------------------- grammar --

test("RFC 8259 grammar: whitespace only between tokens, nothing after the value, no comments or trailing commas", () => {
  ok("mcp_tools", " \t\r\n{ \"server\" :\n\"s1\" } \n");
  for (const bad of ["", "   ", "{", "{}x", "{} {}", "{\"server\":\"s1\",}", "{\"server\":'s1'}", "{server:\"s1\"}", "/*c*/{}",
    "{\"server\":\"s1\"}\u00a0", "\ufeff{}", "{\"a\":tru}", "{\"a\":nul}", "[1,]", "{\"a\":01}", "{\"a\":1.}", "{\"a\":.5}", "{\"a\":+1}",
    "{\"a\":1e}", "{\"a\":- 1}", "{\"a\":\"\\x41\"}", "{\"a\":\"\\u12g4\"}", "{\"a\":\"tab\there\"}", "{\"a\":NaN}", "{\"a\":Infinity}"]) {
    assert.throws(() => tokenize(bad), /./, JSON.stringify(bad));
  }
  assert.equal(canonicalText(tokenize("[ true ,false, null,\"x\" , {} , [] ]")), "[true,false,null,\"x\",{},[]]");
});

test("keys are unique at every depth, compared after unescaping: depth 1 and depth 20", () => {
  refused("mcp_call", call("{\"k\":1,\"k\":2}"), MCP.complete);
  refused("mcp_call", call("{\"k\":1,\"\\u006b\":2}"), MCP.complete);
  refused("mcp_call", call(nested(20, "{\"x\":1,\"x\":1}")), MCP.complete);
  refused("mcp_call", "{\"server\":\"s1\",\"server\":\"s1\",\"name\":\"echo\",\"arguments\":{}}", MCP.complete);
  ok("mcp_call", call(nested(20, "{\"x\":1,\"y\":1}")));
  ok("mcp_call", call("{\"k\":{\"k\":{\"k\":1}}}"));
});

test("no lone surrogates, written literally or as \\u escapes; a pair is one character", () => {
  for (const bad of ["\"\\ud800\"", "\"\\udc00\"", "\"\\ud800x\"", "\"\\ud800\\u0041\"", "\"a\ud800\"", "\"\udc00\"", "\"\\udbff\\ud800\""]) {
    refused("mcp_call", call(`{"s":${bad}}`), MCP.complete);
    assert.throws(() => tokenize(bad), /./, bad);
  }
  const pair = ok("mcp_call", call("{\"s\":\"\\ud83d\\ude00\",\"t\":\"\ud83d\ude00\"}"));
  assert.equal(pair.body, "{\"s\":\"\ud83d\ude00\",\"t\":\"\ud83d\ude00\"}");
});

// ------------------------------------------------------------------------------------------------- numbers --

test("numbers keep their written form and normalise only their spelling", () => {
  /** @type {[string, string][]} */
  const cases = [
    ["0", "0"], ["-0", "0"], ["7", "7"], ["-42", "-42"], ["1234567890123456789012345678901234567890", "1234567890123456789012345678901234567890"],
    ["1.50", "1.5"], ["1e2", "100.0"], ["1.0", "1.0"], ["1e-30", "1.0e-30"], ["-0.0", "0.0"], ["0.0", "0.0"], ["0e5", "0.0"],
    ["0.000123", "0.000123"], ["123.456e2", "12345.6"], ["-1.5e-7", "-0.00000015"], ["1E2", "100.0"], ["1e+2", "100.0"],
    ["1e20", "100000000000000000000.0"], ["1e21", "1.0e+21"], ["1e-20", "0.00000000000000000001"], ["1e-21", "1.0e-21"],
    ["12.5e-22", "1.25e-21"], ["9007199254740993.0", "9007199254740993.0"], ["0.1", "0.1"], ["100.000", "100.0"], ["1e400", "1.0e+400"],
    ["1e-400", "1.0e-400"], ["001e0".slice(2), "1.0"],
  ];
  for (const [text, want] of cases) {
    const number = canonicalNumber(text);
    assert.ok(number, text);
    assert.equal(number.text, want, text);
    assert.equal(number.form, /[.eE]/.test(text) ? "decimal" : "integer", text);
  }
});

test("number bounds: 64 characters of text, 40 integer digits, an exponent of at most 400", () => {
  assert.ok(canonicalNumber("9".repeat(40)));
  assert.equal(canonicalNumber("9".repeat(41)), null, "41 integer digits");
  assert.equal(canonicalNumber("-" + "9".repeat(41)), null);
  assert.ok(canonicalNumber("1." + "0".repeat(62)), "64 characters");
  assert.equal(canonicalNumber("1." + "0".repeat(63)), null, "65 characters");
  assert.equal(canonicalNumber("1e401"), null);
  assert.equal(canonicalNumber("1e-401"), null);
  assert.equal(canonicalNumber("1e0000000400")?.text, "1.0e+400", "leading zeros in the exponent don't count");
  assert.equal(canonicalNumber("123e399"), null, "the scientific exponent past 400 too");
  for (const text of ["9".repeat(41), "1e401"]) refused("mcp_call", call(`{"n":${text}}`), MCP.complete);
  const big = ok("mcp_call", call(`{"n":${"9".repeat(40)},"d":1.50,"z":-0}`));
  assert.equal(big.body, `{"n":${"9".repeat(40)},"d":1.5,"z":0}`, "never a JS number: no rounding");
});

// ---------------------------------------------------------------------------------------- keys per wrapper --

test("mcp_tools: {} lists the servers; server, query and name only, with their own rules", () => {
  assert.deepEqual(ok("mcp_tools", "{}").args, {});
  assert.deepEqual(ok("mcp_tools", "{\"server\":\"s1\"}").args, { server: "s1" });
  assert.deepEqual(ok("mcp_tools", "{\"server\":\"s1\",\"query\":\"list files\"}").args, { server: "s1", query: "list files" });
  assert.deepEqual(ok("mcp_tools", "{\"query\":\"files\"}").args, { query: "files" });
  assert.deepEqual(ok("mcp_tools", "{\"server\":\"s1\",\"name\":\"get.item_v2-x\"}").args, { server: "s1", name: "get.item_v2-x" });
  refused("mcp_tools", "{\"name\":\"x\"}", MCP.names("mcp_tools"));
  refused("mcp_tools", "{\"server\":\"s1\",\"name\":\"x\",\"query\":\"q\"}", MCP.names("mcp_tools"));
  refused("mcp_tools", "{\"Server\":\"s1\"}", MCP.names("mcp_tools"));
  refused("mcp_tools", "{\"server\":\"s1\",\"limit\":5}", MCP.names("mcp_tools"));
  refused("mcp_tools", "{\"server\":5}", MCP.text("mcp_tools", "server"));
  refused("mcp_tools", "{\"server\":\"\"}", MCP.text("mcp_tools", "server"));
  refused("mcp_tools", "{\"query\":\"   \"}", MCP.text("mcp_tools", "query"));
  refused("mcp_tools", "{\"query\":null}", MCP.text("mcp_tools", "query"));
  refused("mcp_tools", `{"server":"${"s".repeat(33)}"}`, MCP.text("mcp_tools", "server"));
  ok("mcp_tools", `{"server":"${"s".repeat(32)}"}`);
  refused("mcp_tools", "{\"server\":\"s 1\"}", MCP.text("mcp_tools", "server"));
  refused("mcp_tools", `{"query":"${"q".repeat(257)}"}`, MCP.text("mcp_tools", "query"));
  ok("mcp_tools", `{"query":"${"\ud83d\ude00".repeat(256)}"}`);
  refused("mcp_tools", `{"server":"s1","name":"${"n".repeat(129)}"}`, MCP.text("mcp_tools", "name"));
  refused("mcp_tools", "{\"server\":\"s1\",\"name\":\"a/b\"}", MCP.text("mcp_tools", "name"));
  refused("mcp_tools", "[]", MCP.complete);
  refused("mcp_tools", "\"s1\"", MCP.complete);
});

test("mcp_call: exactly server, name and arguments, with arguments a JSON object", () => {
  const out = ok("mcp_call", call("{}"));
  assert.deepEqual(out.args, { server: "s1", name: "echo" });
  assert.equal(out.body, "{}");
  refused("mcp_call", "{\"server\":\"s1\",\"name\":\"echo\"}", MCP.names("mcp_call"));
  refused("mcp_call", "{\"server\":\"s1\",\"arguments\":{}}", MCP.names("mcp_call"));
  refused("mcp_call", "{\"server\":\"s1\",\"name\":\"echo\",\"arguments\":{},\"why\":\"x\"}", MCP.names("mcp_call"));
  refused("mcp_call", "{\"server\":\"s1\",\"tool\":\"echo\",\"arguments\":{}}", MCP.names("mcp_call"));
  refused("mcp_call", "{}", MCP.names("mcp_call"));
  for (const bad of ["[]", "\"{}\"", "null", "1", "true"]) refused("mcp_call", call(bad), MCP.argumentsObject);
  refused("mcp_call", "{\"server\":\"s1\",\"name\":\" \",\"arguments\":{}}", MCP.text("mcp_call", "name"));
  refused("mcp_call", "{\"server\":[\"s1\"],\"name\":\"echo\",\"arguments\":{}}", MCP.text("mcp_call", "server"));
  refused("mcp_call", call("{}").replace("}", ""), MCP.complete);
  assert.equal(decodeWrapper("mcp_query", "{}", { nonText: false }).ok, false, "not a stage 1 wrapper");
});

test("arguments: at most 24 levels and 32 KiB of UTF-8 as received", () => {
  ok("mcp_call", call(nested(24)));
  refused("mcp_call", call(nested(25)), MCP.limits);
  refused("mcp_call", call("[".repeat(40) + "]".repeat(40)), MCP.limits);
  refused("mcp_call", call(`{"a":${"[".repeat(30)}${"]".repeat(30)}}`), MCP.limits);
  const fill = (/** @type {number} */ bytes) => `{"t":"${"x".repeat(bytes - 8)}"}`;
  assert.equal(Buffer.byteLength(fill(LIMITS.argumentsBytes)), LIMITS.argumentsBytes);
  ok("mcp_call", call(fill(LIMITS.argumentsBytes)));
  refused("mcp_call", call(fill(LIMITS.argumentsBytes + 1)), MCP.limits);
  // As received: whitespace and escapes count, multi-byte characters count as their UTF-8 bytes.
  const spaced = `{"t":"x"${" ".repeat(LIMITS.argumentsBytes)}}`;
  refused("mcp_call", call(spaced), MCP.limits);
  const wide = `{"t":"${"\u00e9".repeat(LIMITS.argumentsBytes / 2)}"}`;
  refused("mcp_call", call(wide), MCP.limits);
  refused("mcp_call", call(`{"t":"${"x".repeat(70_000)}"}`), MCP.limits);
});

test("object-form arguments, or anything not text, are refused with the object-form text", () => {
  for (const nonText of [true]) assert.deepEqual(decodeWrapper("mcp_call", call("{}"), { nonText }), { ok: false, problem: MCP.objectForm, code: "check" });
  assert.deepEqual(decodeWrapper("mcp_tools", /** @type {any} */ ({ server: "s1" }), { nonText: false }), { ok: false, problem: MCP.objectForm, code: "check" });
});

test("a refusal says where it was found: the tokenizer's own code when the text didn't tokenize, check for every later step", () => {
  const codeOf = (/** @type {string} */ raw) => /** @type {any} */ (decodeWrapper("mcp_call", raw, { nonText: false })).code;
  assert.equal(codeOf(call("{}").slice(0, -1)), "syntax", "a missing closing brace");
  assert.equal(codeOf("not json"), "syntax");
  assert.equal(codeOf(""), "syntax", "empty text doesn't tokenize (the engine reads empty as none before asking)");
  assert.equal(codeOf(call("{\"a\":1,\"a\":2}")), "duplicate");
  assert.equal(codeOf(call("{\"a\":\"\\ud800\"}")), "surrogate");
  assert.equal(codeOf(call(`{"n":${"9".repeat(41)}}`)), "number");
  assert.equal(codeOf("[".repeat(400) + "]".repeat(400)), "depth", "past the tokenizer's own depth");
  assert.equal(codeOf(call("[]")), "check", "arguments that aren't an object");
  assert.equal(codeOf("{\"server\":\"s\"}"), "check", "a missing key");
});

test("a number followed by more number characters is a syntax error, before its size is weighed (the tail check)", () => {
  // Without the tail check, 41 digits then "e" would be refused as a number too long; it isn't JSON at all, and the
  // engine treats text that isn't JSON as a damaged reply.
  for (const text of ["1".repeat(41) + "e", "01", "1.", "1e", "1-2", "9".repeat(41) + "."]) {
    assert.throws(() => tokenize(text, new Map()), (/** @type {any} */ error) => error.code === "syntax", text);
  }
  assert.throws(() => tokenize("1".repeat(41), new Map()), (/** @type {any} */ error) => error.code === "number");
});

test("NUL anywhere, and Solder's stand-in texts for trimmed results, are refused at any depth", () => {
  refused("mcp_call", call("{\"a\":\"x\\u0000y\"}"), MCP.complete);
  refused("mcp_call", call("{\"a\":[{\"b\":\"\\u0000\"}]}"), MCP.complete);
  refused("mcp_call", call("{\"\\u0000\":1}"), MCP.complete);
  refused("mcp_tools", "{\"query\":\"a\\u0000\"}", MCP.complete);
  const standIns = [TEXTS.stub("Read a.js · 4 lines"), TEXTS.superseded("Read a.js"), TEXTS.writtenOver("Read a.js"), TEXTS.argumentsLeftOut,
    TEXTS.resultCut(12345), "[Solder: 1,204 lines, left out of this copy of the chat. Read the file]",
    "prefix " + TEXTS.stub("x") + " suffix"];
  for (const text of standIns) {
    assert.ok(standIn(text), text);
    refused("mcp_call", call(JSON.stringify({ deep: [{ text }] })), MCP.complete);
  }
  refused("mcp_tools", JSON.stringify({ query: TEXTS.resultCut(5) }), MCP.complete);
  refused("mcp_tools", JSON.stringify({ server: "s1", query: "see " + TEXTS.argumentsLeftOut }), MCP.complete);
  for (const fine of ["Solder ran", "left out of this", "characters", "a normal sentence."]) assert.equal(standIn(fine), false, fine);
});

// --------------------------------------------------------------------------------------- canonical form --

test("one canonical form: the model's key order, compact, strings escaped only where they must be", () => {
  const out = ok("mcp_call", call("{ \"b\" : 1 , \"a\" : { \"z\" : \"q\\\"\\\\\\/\\b\\f\\n\\r\\t\\u0001\\u001f\\u007f\u2028é\" , \"y\" : [ 1.0 , -0 ] } }"));
  assert.equal(out.body, "{\"b\":1,\"a\":{\"z\":\"q\\\"\\\\/\\b\\f\\n\\r\\t\\u0001\\u001f\u007f\u2028é\",\"y\":[1.0,0]}}");
  assert.ok(Object.isFrozen(out) && Object.isFrozen(out.args) && Object.isFrozen(out.display));
  assert.equal(JSON.stringify(JSON.parse(out.body)), JSON.stringify(JSON.parse(out.body)), "valid JSON");
  assert.equal(ok("mcp_tools", "{\"query\":\"q\",\"server\":\"s1\"}").body, "{\"query\":\"q\",\"server\":\"s1\"}");
});

test("the identity key: the same across key order and across 1 and 1.0, different for other values or tools", () => {
  const key = (/** @type {string} */ args, server = "s1", name = "echo") =>
    ok("mcp_call", `{"server":"${server}","name":"${name}","arguments":${args}}`).key;
  const base = key("{\"a\":1,\"b\":{\"c\":[1,2],\"d\":\"x\"}}");
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(key("{\"b\":{\"d\":\"x\",\"c\":[1,2]},\"a\":1}"), base, "key order");
  assert.equal(key("{\"a\":1.0,\"b\":{\"c\":[1e0,2.00],\"d\":\"x\"}}"), base, "1 and 1.0");
  assert.equal(key("{\"a\":10e-1,\"b\":{\"c\":[0.1e1,200e-2],\"d\":\"x\"}}"), base);
  assert.notEqual(key("{\"a\":1,\"b\":{\"c\":[2,1],\"d\":\"x\"}}"), base, "array order counts");
  assert.notEqual(key("{\"a\":\"1\",\"b\":{\"c\":[1,2],\"d\":\"x\"}}"), base, "a string isn't a number");
  assert.notEqual(key("{\"a\":1,\"b\":{\"c\":[1,2],\"d\":\"x\"}}", "s2"), base, "another server");
  assert.notEqual(key("{\"a\":1,\"b\":{\"c\":[1,2],\"d\":\"x\"}}", "s1", "echo2"), base, "another tool");
  assert.equal(key("{\"z\":0}"), key("{\"z\":-0.0}"));
  assert.equal(identityKey("s1", "echo", tokenize("{}")), key("{}"));
});

test("display: the canonical text with invisible and direction characters shown as \\uXXXX, marked", () => {
  const hidden = ["\u0080", "\u009f", "\u061c", "\u200b", "\u200f", "\u202a", "\u202e", "\u2060", "\u2066", "\u2069", "\u2028", "\u2029", "\ufeff"];
  const out = ok("mcp_call", call(JSON.stringify({ t: "a" + hidden.join("") + "b", plain: "é\u00a0x" })));
  const { text, marks } = out.display;
  assert.equal(marks.length, hidden.length);
  for (const [index, [start, end]] of marks.entries()) {
    assert.equal(text.slice(start, end), "\\u" + hidden[index].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
  }
  assert.ok(text.includes("é\u00a0x"), "other characters as they are");
  assert.ok(!hidden.some((c) => text.includes(c)));
  assert.ok(out.body.includes(hidden.join("")), "the body keeps every code point");
  assert.deepEqual(displayOf("{\"a\":\"\u200b\"}"), { text: "{\"a\":\"\\u200B\"}", marks: [[6, 12]] });
});

test("bounds after rendering: canonical body 32 KiB, display 64 KiB", () => {
  assert.ok(LIMITS.bodyBytes === 32 * 1024 && LIMITS.displayBytes === 64 * 1024);
  // A number's spelling can grow: 1e20 (4 bytes) is written as 100000000000000000000.0 (23).
  const numbers = (/** @type {number} */ count) => `{"n":[${Array(count).fill("1e20").join(",")}]}`;
  ok("mcp_call", call(numbers(1000)));
  assert.ok(Buffer.byteLength(numbers(1500)) < LIMITS.argumentsBytes, "within what may be received");
  refused("mcp_call", call(numbers(1500)), MCP.limits);
  // A C1 control takes 2 bytes as received and 6 on display: within 32 KiB received, past 64 KiB shown.
  const c1 = (/** @type {number} */ count) => JSON.stringify({ t: "\u0085".repeat(count) });
  ok("mcp_call", call(c1(10_000)));
  assert.ok(Buffer.byteLength(c1(11_000)) < LIMITS.argumentsBytes);
  refused("mcp_call", call(c1(11_000)), MCP.limits);
});

// ------------------------------------------------------------------------------ edges the mutation runs found --

test("only the four JSON whitespace characters separate tokens: no vertical tab, form feed, no-break space or BOM", () => {
  for (const space of ["\v", "\f", "\u00a0", "\u2028", "\ufeff"]) {
    assert.throws(() => tokenize(`{"a":${space}1}`), { code: "syntax" }, JSON.stringify(space));
    refused("mcp_call", call(`{"k":${space}1}`), MCP.complete);
  }
});

test("a literal high surrogate needs its low half straight after it; escapes outside RFC 8259 are refused", () => {
  assert.throws(() => tokenize("\"\ud800x\""), { code: "surrogate" });
  refused("mcp_call", call("{\"s\":\"\ud800x\"}"), MCP.complete);
  for (const escape of ["\\v", "\\a", "\\0", "\\'", "\\U0041"]) {
    assert.throws(() => tokenize(`"${escape}"`), { code: "syntax" }, escape);
    refused("mcp_call", call(`{"s":"${escape}"}`), MCP.complete);
  }
});

test("the tokenizer stops at its own depth, objects and arrays alike, before recursion goes any deeper", () => {
  const objects = (/** @type {number} */ n) => "{\"a\":".repeat(n) + "1" + "}".repeat(n);
  const arrays = (/** @type {number} */ n) => "[".repeat(n) + "1" + "]".repeat(n);
  tokenize(objects(25));
  tokenize(arrays(25));
  assert.throws(() => tokenize(objects(26)), { code: "depth" });
  assert.throws(() => tokenize(arrays(26)), { code: "depth" });
});

test("a written exponent past 400 is refused even when the value's own is within it; a number's sign is part of its identity", () => {
  assert.equal(canonicalNumber("0.1e400")?.text, "1.0e+399");
  assert.equal(canonicalNumber("0.1e401"), null);
  assert.equal(canonicalNumber("10e-401"), null);
  const key = (/** @type {string} */ args) => ok("mcp_call", call(args)).key;
  assert.notEqual(key("{\"n\":-1}"), key("{\"n\":1}"));
  assert.notEqual(key("{\"n\":-1.5}"), key("{\"n\":1.5}"));
  assert.equal(key("{\"n\":-0}"), key("{\"n\":0.0}"), "zero has no sign");
});
