// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseReply, visibleText, resultMessage, assistOutbound, carryOver, stripSetup } = require("../src/assist.js");
const { ASSIST, RULES, TOOLS, TEXTS } = require("../src/prompt.js");

/** A reply ending with one tool block. @param {string} payload @param {string} [prose] */
const request = (payload, prose = "Let me check.") => `${prose}\n\n\`\`\`tool\n${payload}\n\`\`\``;
const one = (/** @type {string} */ reply) => parseReply(reply).calls[0];

test("parser: Windows paths with single backslashes, nested arguments, trailing commas", () => {
  assert.deepEqual(one(request(String.raw`{"tool": "read_file", "path": "C:\Work\a.txt"}`)), { name: "read_file", args: { path: "C:\\Work\\a.txt" } });
  assert.deepEqual(one(request(String.raw`{"tool": "read_file", "path": "C:\Users\Me\a.txt"}`)).args.path, "C:\\Users\\Me\\a.txt");
  assert.deepEqual(one(request('{"tool": "edit_file", "arguments": {"path": "a", "old_text": "x", "new_text": "y",}}')).args,
    { path: "a", old_text: "x", new_text: "y" });
});

test("parser: content holding code fences, real newlines, or an unescaped quote (salvaged) still comes through", () => {
  const fenced = one(request('{"tool": "write_file", "path": "n.md", "content": "# Notes\\n\\n```python\\nprint(1)\\n```\\n"}'));
  assert.equal(fenced.args.content, "# Notes\n\n```python\nprint(1)\n```\n");
  const raw = one(request('{"tool": "write_file", "path": "a.ps1", "content": "line one\n\tline two\n"}'));
  assert.equal(raw.args.content, "line one\n\tline two\n");
  const broken = parseReply(request(String.raw`{"tool": "write_file", "path": "C:\Scripts\new.ps1", "content": "Write-Host "hi"\n$x = 1"}`)).calls[0];
  assert.ok(broken.salvaged);
  assert.equal(broken.args.path, "C:\\Scripts\\new.ps1", "a path keeps its \\n");
  assert.equal(broken.args.content, "Write-Host \"hi\"\n$x = 1");
});

test("parser: curly quotes, aliases, camelCase names, the name/arguments and OpenAI shapes", () => {
  assert.deepEqual(one(request("{\u201ctool\u201d: \u201cfind_files\u201d, \u201cglob\u201d: \u201c*.ps1\u201d}")), { name: "find_files", args: { glob: "*.ps1" } });
  assert.deepEqual(one(request('{"tool": "read_file", "file_path": "a.js"}')).args, { path: "a.js" });
  assert.equal(one(request('{"tool": "readFile", "path": "a.js"}')).name, "read_file");
  assert.deepEqual(one(request('{"name": "read_file", "arguments": {"path": "a.js"}}')), { name: "read_file", args: { path: "a.js" } });
  assert.deepEqual(one(request('{"type": "function", "function": {"name": "read_file", "arguments": "{\\"path\\": \\"a.js\\"}"}}')),
    { name: "read_file", args: { path: "a.js" } });
});

test("parser: problems are reported; ordinary code and JSON in an answer are never requests", () => {
  assert.deepEqual(parseReply("Just an answer."), { calls: [], problem: "", unknown: "", found: false, visible: "Just an answer.", after: 0 });
  const oops = parseReply(request("{oops"));
  assert.ok(oops.found && !oops.calls.length && /JSON/.test(oops.problem));
  const unknown = parseReply(request('{"tool": "format_disk"}'));
  assert.equal(unknown.unknown, "format_disk");
  assert.match(parseReply(request('{"tool": "read_file"}')).problem, /read_file needs 'path'/);
  assert.equal(parseReply("```powershell\nGet-Date\n```").found, false);
  assert.equal(parseReply('Your package.json:\n\n```json\n{"name": "my-app", "version": "1.0.0"}\n```').found, false);
  // An unreadable example with prose after it is part of the explanation; one at the end is asked for again.
  assert.equal(parseReply('For example:\n\n```tool\n{oops\n```\n\nThat is how a request looks, roughly.').found, false);
});

test("parser: a request that can't be used, among ones that can, is never dropped without a word", () => {
  const edit = (/** @type {string} */ file) => request(JSON.stringify({ tool: "edit_file", path: file, old_text: "a", new_text: "b" }));
  const bad = request('{"tool": "edit_file", "path": "two.js", "old_text": "a"}'); // no new_text
  const paths = (/** @type {any} */ parsed) => parsed.calls.map((/** @type {any} */ c) => c.args.path);
  // In the middle, with a closing sentence after it: it was taken for an example and left out, so one.js and three.js
  // ran with nothing said about two.js.
  let parsed = parseReply(["Renaming it.", edit("one.js"), bad, edit("three.js"), "That covers all three files."].join("\n\n"));
  assert.deepEqual([paths(parsed), parsed.problem, parsed.after], [["one.js"], "edit_file needs 'new_text'", 1]);
  // In the middle, ending the reply: the ones before it run, and how many came after is known.
  parsed = parseReply(["Renaming it.", edit("one.js"), bad, edit("three.js"), edit("four.js")].join("\n\n"));
  assert.deepEqual([paths(parsed), parsed.after], [["one.js"], 2]);
  // Last, with a sentence after it.
  parsed = parseReply(["Renaming it.", edit("one.js"), edit("two.js"), bad, "All done."].join("\n\n"));
  assert.deepEqual([paths(parsed), parsed.problem, parsed.after], [["one.js", "two.js"], "edit_file needs 'new_text'", 0]);
  // A tool that doesn't exist, in the middle.
  parsed = parseReply([edit("one.js"), request('{"tool": "patch_file", "path": "two.js"}'), edit("three.js")].join("\n\n"));
  assert.deepEqual([paths(parsed), parsed.unknown, parsed.after], [["one.js"], "patch_file", 1]);
  // An example in an explanation, in a reply with no real request, is still only text.
  parsed = parseReply('You would write:\n\n```tool\n{"tool": "read_file"}\n```\n\nand my extension answers with its lines.');
  assert.deepEqual([parsed.found, parsed.calls.length, parsed.problem], [false, 0, ""]);
  // Cut off at the length limit partway through the last request: the one before it runs, and the cut one is said.
  const tail = "```tool\n" + String.raw`{"tool": "write_file", "path": "two.ps1", "content": "Write-Host "hi"`;
  parsed = parseReply(edit("one.js") + "\n\n" + tail, { cutOff: true });
  assert.deepEqual([paths(parsed), parsed.problem, parsed.after], [["one.js"], "it was cut off before it ended", 0]);
  assert.deepEqual(paths(parseReply(edit("one.js") + "\n\n" + edit("two.js"), { cutOff: true })), ["one.js", "two.js"], "whole requests in a cut-off reply still run");
});

test("parser: bare JSON at the end, a forgotten fence, several requests, a repeat, and a cut-off salvaged call", () => {
  assert.equal(one('Reading it.\n{"tool": "read_file", "path": "a.js"}').args.path, "a.js");
  assert.equal(one('Reading it.\n{"tool": "read_file", "path": "a.js"}\nThen I will fix it.').args.path, "a.js");
  const two = parseReply(request('{"tool": "read_file", "path": "a.js"}') + "\n\n" + "```tool\n{\"tool\": \"read_file\", \"path\": \"b.js\"}\n```");
  assert.deepEqual(two.calls.map((c) => c.args.path), ["a.js", "b.js"]);
  const twice = parseReply(request('{"tool": "read_file", "path": "a.js"}') + "\n\n" + "```tool\n{\"tool\": \"read_file\", \"path\": \"a.js\"}\n```");
  assert.equal(twice.calls.length, 1);
  const cut = request(String.raw`{"tool": "write_file", "path": "a.ps1", "content": "Write-Host "hi"`);
  assert.equal(parseReply(cut, { cutOff: true }).calls.length, 0, "a salvaged call cut off at the limit isn't run");
});

test("the visible text: what comes before a request; a half-typed fence held back while streaming", () => {
  assert.equal(visibleText(request('{"tool": "find_files", "glob": "*"}', "Looking.")), "Looking.");
  assert.equal(visibleText("Checking now ``", true), "Checking now ");
  assert.equal(visibleText("Checking now ``"), "Checking now ``");
  assert.equal(visibleText("Use `ls` here"), "Use `ls` here");
  assert.equal(visibleText('Writing it now.\n\n```tool\n{"tool": "write_file", "path": "a.ps1", "content": "xx', true), "Writing it now.");
});

test("a result is fenced with more backticks than its output holds, and the closing line comes once", () => {
  const text = resultMessage("read_file x", "a\n````\nb", false, true);
  assert.ok(text.includes("`````\na\n````\nb\n`````"));
  assert.ok(text.endsWith(ASSIST.resultClosing));
  assert.ok(resultMessage("read_file y", "nope", true, false).startsWith(ASSIST.resultFailed("read_file y")));
});

test("the introduction: plain first person, every tool, the user's message last; not the Tool lane's rules", () => {
  const intro = ASSIST.introduce({ workspace: "C:\\work", instructions: [{ path: "AGENTS.md", text: "Use tabs." }], rules: "Be brief.",
    docs: [{ path: "D:\\Docs", about: "the API" }] }, "What's in src?");
  assert.ok(intro.startsWith(ASSIST.lead));
  assert.ok(intro.endsWith(ASSIST.messageLead + "\n\nWhat's in src?"));
  for (const name of Object.keys(TOOLS).filter((t) => t !== "delegate")) assert.ok(intro.includes(`- ${name}: `), name);
  assert.ok(!intro.includes("- delegate: "), "delegate is Tool-lane only");
  for (const word of ["SYSTEM", "You are", "[INST"]) assert.ok(!intro.includes(word), word);
  assert.ok(!/the user/i.test(intro), "first person throughout: the user is the one speaking");
  assert.ok(!intro.includes(RULES.slice(0, 80)), "the Tool lane's rules aren't in it");
  assert.ok(intro.includes("Use tabs.") && intro.includes("Be brief.") && intro.includes("D:\\Docs: the API"));
});

/** A stored chat on the native shape, as Solder keeps every chat. */
function storedChat() {
  return { compaction: null, messages: [
    { role: "user", content: "(time)\n\nFix a.js", meta: { sent: ASSIST.introduce({ workspace: "C:\\w" }, "(time)\n\nFix a.js") } },
    { role: "assistant", content: "Reading.", meta: { lane: "assist", raw: request('{"tool": "read_file", "path": "a.js"}', "Reading.") },
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: "1\tconst x = 1;", meta: { name: "read_file", label: "read_file a.js" } },
    { role: "assistant", content: "Fixing both.", tool_calls: [
      { id: "c2", type: "function", function: { name: "edit_file", arguments: "{\"path\":\"a.js\",\"old_text\":\"1\",\"new_text\":\"2\"}" } },
      { id: "c3", type: "function", function: { name: "remove_item", arguments: "{\"path\":\"b.js\"}" } }] },
    { role: "tool", tool_call_id: "c2", content: "Edited a.js", meta: { name: "edit_file", label: "edit_file a.js" } },
    { role: "tool", tool_call_id: "c3", content: TEXTS.declined, meta: { name: "remove_item", label: "remove_item b.js", failed: true } },
    { role: "user", content: "(time)\n\nAnd c.js too" },
  ] };
}

test("rendering: native messages as Assist turns; a batch is one message; first person; never two user messages in a row", () => {
  const turns = assistOutbound(storedChat(), (m) => m.content);
  assert.deepEqual(turns.map((t) => t.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.ok(turns[0].content.startsWith(ASSIST.lead), "the introduction, as it was sent");
  assert.ok(turns[1].content.includes("```tool"), "the model's own words, as it wrote them");
  assert.ok(turns[3].content.includes('"tool":"edit_file"'), "a Tool-lane reply's calls, as tool blocks");
  const results = turns[4].content;
  assert.equal(results.split(ASSIST.resultClosing).length, 2, "the closing line once, on the last result");
  assert.ok(results.includes(ASSIST.resultFailed("remove_item b.js")) && results.includes("I declined this."));
  assert.ok(!/the user/i.test(results));
  assert.ok(results.endsWith("And c.js too"), "the typed message joined after the results");
  // A compacted chat starts with its recap.
  const compacted = { ...storedChat(), compaction: { through: 3, summary: "SUMMARY" } };
  const recap = assistOutbound(compacted, (m) => m.content);
  assert.equal(recap[0].content, TEXTS.compaction);
  assert.equal(recap[1].content, "SUMMARY");
});

test("carrying over: the setup once, the conversation as Me and You, then the new message; the oldest go first when long", () => {
  const setup = ASSIST.setup({ workspace: "C:\\w" });
  const rendered = assistOutbound(storedChat(), (m) => m.content);
  const text = carryOver(setup, rendered, 1_000_000);
  assert.ok(text.startsWith(setup));
  assert.equal(text.split(ASSIST.lead).length, 2, "the introduction isn't repeated from the first message");
  assert.ok(text.includes(ASSIST.carryOverLead) && text.includes("Me:\n(time)\n\nFix a.js") && text.includes("You:\nReading."));
  assert.ok(text.includes(ASSIST.carryOverEnd));
  assert.ok(text.endsWith("And c.js too"));
  const tight = carryOver(setup, rendered, setup.length + 700);
  assert.match(tight, /\(\d earlier messages? (is|are) left out here\.\)/);
  assert.equal(stripSetup(rendered[0].content), "(time)\n\nFix a.js");
});

test("a carry-over leaves out the whole 'setup changed' note, even when the setup itself has a line ending ')' then a blank line", () => {
  const { ASSIST, timeNote } = require("../src/prompt.js");
  const message = timeNote(new Date(2026, 10, 15, 20, 5)) + "\n\nFix a.js";
  const setup = "Rules (mine)\n\nNever edit generated/ (it's rebuilt)\n\nMore.";
  assert.equal(stripSetup(ASSIST.setupChanged(setup) + "\n\n" + message), message);
  assert.equal(stripSetup(ASSIST.setupChanged("plain") + "\n\n" + message), message, "the plain case, as before");
});

test("the requests being written, for the panel's progress line: the tool, the file, how much so far", () => {
  const { draftingRequests } = require("../src/assist.js");
  const edit = request(JSON.stringify({ tool: "edit_file", path: "src/one.js", old_text: "a", new_text: "b" }));
  const writing = "```tool\n" + String.raw`{"tool": "write_file", "path": "C:\\Scripts\\new.ps1", "content": "# Notes\n` + "```powershell" + String.raw`\nGet-Date\n` + "```" + String.raw`\nand more`;
  const calls = draftingRequests("Renaming it.\n\n" + edit + "\n\n" + writing);
  assert.deepEqual(calls.map((c) => [c.name, c.path]), [["edit_file", "src/one.js"], ["write_file", "C:\\Scripts\\new.ps1"]]);
  assert.ok(calls[1].chars > 40, "the one still coming counts what has arrived");
  assert.deepEqual(draftingRequests("Only words so far, and some `code`."), []);
  assert.deepEqual(draftingRequests("See:\n\n```powershell\nGet-Date\n```\n"), [], "ordinary code is no request");
  assert.deepEqual(draftingRequests('Let me look.\n\n```tool\n{"to').map((c) => c.name), [""], "before its name has arrived, it's still a request being written");
  // A path inside the text being written isn't taken for the file the request is about.
  const inner = draftingRequests(request(String.raw`{"tool": "write_file", "content": "{\"path\": \"other.js\"}", "path": "real.js"}`));
  assert.equal(inner[0].path, "");
});

test("a switch to another Assist model: whether the conversation it would be carried over in would leave its start out", () => {
  const { wouldLeaveOut, prefixHash } = require("../src/assist.js");
  const resultText = (/** @type {any} */ m) => m.content;
  const chat = { messages: /** @type {any[]} */ ([]), compaction: null, assist: /** @type {any} */ (null) };
  for (let turn = 0; turn < 30; turn++) {
    chat.messages.push({ role: "user", content: `request ${turn} ` + "x".repeat(200) }, { role: "assistant", content: `answer ${turn} ` + "y".repeat(3800) });
  }
  const context = { workspace: "C:\work" };
  // About 30,000 tokens of conversation: under the default 200,000, nothing is left out.
  assert.equal(wouldLeaveOut(chat, "model-b", {}, context, resultText), null);
  // Under a 10,000-token carry-over, the oldest go: said how many, and that the first request is among them.
  const left = wouldLeaveOut(chat, "model-b", { assistCarryTokens: 10_000 }, context, resultText);
  assert.ok(left && left.left > 30 && left.left < 60, JSON.stringify(left));
  assert.ok(left.tokens > 28_000 && left.tokens < 36_000, `about the conversation's size: ${left.tokens}`);
  assert.equal(left.budget, 10_000);
  assert.equal(left.first, true);
  // The same model, whose session holds the chat already: nothing is carried over.
  chat.assist = { fields: { session: "s1", token: "t1" }, model: "model-b", held: chat.messages.length, heldHash: prefixHash(chat.messages, chat.messages.length) };
  assert.equal(wouldLeaveOut(chat, "model-b", { assistSessionBlock: "test_session", assistCarryTokens: 10_000 }, context, resultText), null);
  assert.ok(wouldLeaveOut(chat, "model-c", { assistSessionBlock: "test_session", assistCarryTokens: 10_000 }, context, resultText), "another model starts with nothing");
  // After a summary, the left-out part is in it: the start isn't lost (and here it all fits).
  chat.compaction = /** @type {any} */ ({ summary: "SUMMARY", through: 56 });
  const after = wouldLeaveOut(chat, "model-c", { assistCarryTokens: 10_000 }, context, resultText);
  assert.equal(after, null);
  assert.equal(wouldLeaveOut({ messages: [], compaction: null }, "model-b", {}, context, resultText), null, "an empty chat has nothing to lose");
});

test("parser: CRLF multi-block, unclosed fence, consecutive objects in one block, multi bare JSON, and salvage safety", () => {
  // CRLF multi-block reply: both blocks parsed (previously block 2 was dropped).
  const crlf = '```tool\r\n{"tool": "read_file", "path": "a.js"}\r\n```\r\n\r\n```tool\r\n{"tool": "read_file", "path": "b.js"}\r\n```';
  assert.deepEqual(parseReply(crlf).calls.map((c) => c.args.path), ["a.js", "b.js"]);
  // Missing closing fence on block 1 before block 2: block 2 is not swallowed.
  const unclosed = '```tool\n{"tool": "read_file", "path": "a.js"}\n```tool\n{"tool": "read_file", "path": "b.js"}\n```';
  assert.deepEqual(parseReply(unclosed).calls.map((c) => c.args.path), ["a.js", "b.js"]);
  // Consecutive JSON objects inside one ```tool block.
  const multiInOne = '```tool\n{"tool": "read_file", "path": "a.js"}\n{"tool": "read_file", "path": "b.js"}\n```';
  assert.deepEqual(parseReply(multiInOne).calls.map((c) => c.args.path), ["a.js", "b.js"]);
  // Multiple unfenced bare JSON requests at the end of a reply and with trailing prose.
  const bareEnd = 'Looking:\n{"tool": "read_file", "path": "a.js"}\n{"tool": "read_file", "path": "b.js"}';
  assert.deepEqual(parseReply(bareEnd).calls.map((c) => c.args.path), ["a.js", "b.js"]);
  const bareProse = '{"tool": "read_file", "path": "a.js"}\n{"tool": "read_file", "path": "b.js"}\nChecking those.';
  assert.deepEqual(parseReply(bareProse).calls.map((c) => c.args.path), ["a.js", "b.js"]);
  // salvage(): unquoted JS { path: "evil.js" } inside broken content before real "path" must NOT hijack path.
  const unquotedInner = request('{"tool": "write_file", "content": "const cfg = { path: \\"evil.js\\" }; say "hi"", "path": "real.js"}');
  const salvaged = parseReply(unquotedInner);
  assert.equal(salvaged.calls[0]?.args.path, "real.js");
  // salvage(): quoted duplicate "path" inside broken content before real "path" on write_file refuses salvage (asks to repair).
  const ambiguousInner = request('{"tool": "write_file", "content": "const cfg = {"path": "evil.js"}; say "hi"", "path": "real.js"}');
  const refused = parseReply(ambiguousInner);
  assert.equal(refused.calls.length, 0);
  assert.ok(refused.found && /JSON/.test(refused.problem));
  // Unfenced bare request followed by trailing bracketed prose is not misclassified as broken JSON.
  const bareBracket = parseReply('{"tool": "read_file", "path": "a.js"}\n[Note: checking config next]');
  assert.equal(bareBracket.calls.length, 1);
  assert.equal(bareBracket.calls[0].args.path, "a.js");
  assert.equal(bareBracket.problem, "");
  // Fenced ```tool block followed by trailing [1] or {example} prose outside the fence parses cleanly.
  const fencedBracket = parseReply('```tool\n{"tool": "read_file", "path": "a.js"}\n```\n[1] Checking {example} next.');
  assert.equal(fencedBracket.calls.length, 1);
  assert.equal(fencedBracket.calls[0].args.path, "a.js");
  assert.equal(fencedBracket.problem, "");
  // Two consecutive requests in one ```tool block where the second is broken/unclosed JSON still reports a problem.
  const brokenSecond = parseReply('```tool\n{"tool": "read_file", "path": "a.js"}\n{"tool": "read_file", "path": "b.js\n```');
  assert.equal(brokenSecond.calls.length, 1);
  assert.ok(brokenSecond.found && brokenSecond.problem !== "");
});

test("parser: Python-style tool_code call-syntax fallback (and ordinary python code stays text)", () => {
  const { visibleText, draftingRequests } = require("../src/assist.js");
  // Single call in ```tool_code with keyword args and Python booleans/numbers.
  const one = parseReply('Checking that file.\n\n```tool_code\nprint(default_api.read_file(path="src/app.js", start_line=1, end_line=25))\n```');
  assert.equal(one.calls.length, 1);
  assert.deepEqual(one.calls[0], { name: "read_file", args: { path: "src/app.js", start_line: 1, end_line: 25 } });
  assert.equal(one.visible, "Checking that file.");
  assert.equal(one.problem, "");
  assert.equal(visibleText('Checking.\n\n```tool_code\nread_file(path="a.js")', true), "Checking.");
  assert.equal(draftingRequests('Checking.\n\n```tool_code\nprint(default_api.read_file(path="a.js"))\n```')[0]?.name, "read_file");

  // Positional args, raw Windows path, Python booleans, and multiple calls in one block.
  const multi = parseReply('```tool_code\nread_file(r"C:\\temp\\new.ps1")\nsearch("TODO", regex=False, files_only=True)\n```');
  assert.equal(multi.calls.length, 2);
  assert.deepEqual(multi.calls[0], { name: "read_file", args: { path: "C:\\temp\\new.ps1" } });
  assert.deepEqual(multi.calls[1], { name: "search", args: { query: "TODO", regex: false, files_only: true } });

  // Triple-quoted multiline content containing inner code fences does not prematurely close the block.
  const multiLine = parseReply('```tool_code\nwrite_file(path="README.md", content="""# Hi\n```js\nconst x = 1;\n```\nDone.""")\n```\n\n```tool_code\nread_file("README.md")\n```');
  assert.equal(multiLine.calls.length, 2);
  assert.equal(multiLine.calls[0].args.path, "README.md");
  assert.equal(multiLine.calls[0].args.content, "# Hi\n```js\nconst x = 1;\n```\nDone.");
  assert.equal(multiLine.calls[1].args.path, "README.md");

  // Explicit default_api.<tool>(...) works inside ```python blocks, while ordinary Python code does NOT.
  const pyApi = parseReply('```python\nprint(default_api.find_files(glob="*.js"))\n```');
  assert.equal(pyApi.calls.length, 1);
  assert.deepEqual(pyApi.calls[0], { name: "find_files", args: { glob: "*.js" } });

  const normalPy = parseReply('Here is an example:\n\n```python\nsearch("hello")\nprint(read_file("notes.txt"))\n```');
  assert.equal(normalPy.calls.length, 0);
  assert.equal(normalPy.found, false);
});

test("#16: Assist streams and preserves ordinary JSON examples without revealing private tool payloads", async () => {
  const { Engine } = require("../src/engine.js");
  const { GatewayError } = require("../src/gateway.js");

  // 1. Ordinary tsconfig.json streams once its opening key rules out a tool call, and survives partial disconnects.
  const cfg = 'Use this config:\n\n```json\n{\n  "compilerOptions": {\n    "strict": true,\n    "target": "ES2022"\n  }\n}\n```\n';
  assert.equal(visibleText('Use this config:\n\n```json\n', true), "Use this config:", "ambiguous empty json fence held briefly");
  assert.equal(visibleText('Use this config:\n\n```json\n{"to', true), "Use this config:", "tool-key prefix held while streaming");
  assert.equal(visibleText(cfg.slice(0, 60), true), cfg.slice(0, 60), "ordinary JSON streams live");
  assert.equal(visibleText(cfg.slice(0, 60), false), cfg.slice(0, 60), "interrupted ordinary JSON preserved");
  assert.equal(visibleText(cfg, true), cfg);

  // 2. Ordinary package.json starting with "name": "my-app" is shown once the non-tool name completes.
  const pkg = 'Example:\n\n```json\n{\n  "name": "my-app",\n  "version": "1.0.0"\n}\n```';
  assert.equal(visibleText(pkg, true), pkg);
  assert.equal(visibleText(pkg, false), pkg);

  // 3. Genuine tool payloads in ```json or ```tool stay hidden during streaming and partial disconnects.
  const jsonTool = 'Checking.\n\n```json\n{"tool": "read_file", "path": "secret.js"}\n```';
  assert.equal(visibleText(jsonTool, true), "Checking.");
  assert.equal(visibleText(jsonTool.slice(0, 42), false), "Checking.");
  const namedTool = 'Checking.\n\n```json\n{"name": "read_file", "path": "secret.js"}\n```';
  assert.equal(visibleText(namedTool, true), "Checking.");
  assert.equal(visibleText(namedTool, false), "Checking.");

  // 4. Ordinary JSON followed by a real ```tool block shows the JSON and hides the tool block.
  const mixed = cfg + '\nNow reading:\n\n```tool\n{"tool": "read_file", "path": "tsconfig.json"}\n```';
  assert.equal(visibleText(mixed, true), cfg + "\nNow reading:");
  assert.equal(visibleText(mixed, false), cfg + "\nNow reading:");

  // 5. Real Engine Assist streaming emits chunks of ordinary JSON live and preserves partial JSON on mid-stream drop.
  const chunks = ['Use this:\n\n', '```json\n', '{"comp', 'ilerOptions": {"strict": true'];
  const deltas = /** @type {string[]} */ ([]);
  const chat = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "AssistJSON" };
  const eng = new Engine({
    settings: () => ({ model: "assist-a", assistModels: ["assist-a"], compactAt: 100_000, assistMaxRounds: 10 }),
    host: { systemPrompt: async () => "", assistContext: async () => ({ workspace: "W" }), save: async () => {}, needsApproval: () => null, runTool: async () => ({ output: "ok", summary: "ok" }) },
    client: {
      async reply(req) {
        let sent = "";
        for (const c of chunks) { sent += c; req.onText?.(c); }
        throw Object.assign(new GatewayError("Stream dropped", { transient: false }), { partial: sent });
      },
    },
    onEvent: (e) => { if (e.type === "delta") deltas.push(e.text); },
  });
  await eng.ask(chat, "Show tsconfig");
  assert.equal(deltas.join(""), chunks.join(""), "Engine streamed every ordinary JSON chunk live");
  assert.equal(chat.messages.at(-1)?.content, chunks.join(""), "partial ordinary JSON preserved on disconnect");

  // 6. Empty fenced blocks (LF, CRLF, txt/json, split over chunks) before a real tool block never leak tool JSON.
  const emptyTxtLF = 'Empty:\n\n```txt\n```\n\nReading:\n\n```tool\n{"tool": "read_file", "path": "a.js"}\n```';
  const emptyTxtCRLF = emptyTxtLF.replace(/\n/g, "\r\n");
  const emptyJsonLF = 'Empty:\n\n```json\n```\n\n```tool\n{"tool": "read_file", "path": "a.js"}\n```';
  const emptyThenJsonThenTool = 'Empty:\n\n```txt\n```\n\nConfig:\n\n```json\n{"compilerOptions":{"strict":true}}\n```\n\n```tool\n{"tool": "read_file", "path": "a.js"}\n```';
  for (const [label, sample, expectedVis] of [
    ["empty txt LF", emptyTxtLF, "Empty:\n\n```txt\n```\n\nReading:"],
    ["empty txt CRLF", emptyTxtCRLF, "Empty:\r\n\r\n```txt\r\n```\r\n\r\nReading:"],
    ["empty json LF", emptyJsonLF, "Empty:\n\n```json\n```"],
    ["empty + ordinary JSON + tool", emptyThenJsonThenTool, 'Empty:\n\n```txt\n```\n\nConfig:\n\n```json\n{"compilerOptions":{"strict":true}}\n```'],
  ]) {
    assert.equal(visibleText(sample, true), expectedVis, `${label} streaming`);
    assert.equal(visibleText(sample, false), expectedVis, `${label} non-streaming`);
    assert.equal(visibleText(sample.slice(0, -8), false), expectedVis, `${label} partial disconnect`);
    const parsed = parseReply(sample);
    assert.equal(parsed.calls.length, 1, `${label} parsed once`);
    assert.deepEqual(parsed.calls[0], { name: "read_file", args: { path: "a.js" } });
  }

  // Chunk-split Engine streaming across empty LF/CRLF fences (including split closing ticks & CRLF boundary).
  for (const [label, parts] of [
    ["LF split", ['Empty:\n\n```txt\n', '```\n\nReading:\n\n', '```tool\n{"tool": "read_file", "path": "a.js"}\n```']],
    ["CRLF split across \\r\\n", ['Empty:\r\n\r\n```txt\r\n', '```\r', '\n\r\nReading:\r\n\r\n```tool\r\n{"tool": "read_file", "path": "a.js"}\r\n```']],
    ["empty json split mid-ticks", ['Empty:\n\n```json\n', '``', '`\n```tool\n{"tool": "read_file", "path": "a.js"}\n```']],
  ]) {
    const streamed = /** @type {string[]} */ ([]);
    const ran = /** @type {any[]} */ ([]);
    let step = 0;
    const c2 = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: label };
    const e2 = new Engine({
      settings: () => ({ model: "assist-a", assistModels: ["assist-a"], compactAt: 100_000, assistMaxRounds: 4 }),
      host: {
        systemPrompt: async () => "",
        assistContext: async () => ({ workspace: "W" }),
        save: async () => {},
        needsApproval: () => null,
        runTool: async (name, args) => { ran.push({ name, args }); return { output: "1\tok", summary: "Read a.js" }; },
      },
      client: {
        async reply(req) {
          step++;
          if (step === 1) {
            let full = "";
            for (const p of parts) { full += p; req.onText?.(p); }
            return { content: full, calls: [], finishReason: "stop", usage: { total_tokens: 10 } };
          }
          return { content: "Done.", calls: [], finishReason: "stop", usage: { total_tokens: 10 } };
        },
      },
      onEvent: (ev) => { if (ev.type === "delta" && step === 1) streamed.push(ev.text); },
    });
    await e2.ask(c2, "read it");
    assert.ok(!streamed.join("").includes('"read_file"'), `${label}: no tool JSON leaked during streaming`);
    assert.ok(!streamed.join("").includes("```tool"), `${label}: no tool fence leaked during streaming`);
    assert.deepEqual(ran, [{ name: "read_file", args: { path: "a.js" } }], `${label}: tool parsed and executed once`);
  }
});
