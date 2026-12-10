// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { renderMarkdownHtml, preparePreviewHtml, bustLocalAssetUrls } = require("../src/preview.js");
const { bracesBalance } = require("../src/paste.js");
const { parseReply } = require("../src/assist.js");
const { Engine, parseArguments, removeTurn, CacheDiscount } = require("../src/engine.js");
const { GatewayClient, ChatStream, SseParser } = require("../src/gateway.js");
const { assistTwin } = require("../src/lanes.js");
const { truncateOutput } = require("../src/terminal.js");
const { netChanges } = require("../src/review.js");
const { SavedKey } = require("../src/key.js");
const { writeZip } = require("../src/zip.js");

test("preview hardening: linear Markdown URL regex, CSP inside head on BOM/leading text/<title>, base href fallback, and asset cache-busting", () => {
  const t0 = Date.now();
  renderMarkdownHtml("[a](" + "a".repeat(200));
  renderMarkdownHtml("![img](" + "b".repeat(200));
  renderMarkdownHtml("[x](https://example.com/w/A_(b_(c)))");
  assert.ok(Date.now() - t0 < 250, "unclosed/nested Markdown link regex must not backtrack exponentially");

  const bomMd = renderMarkdownHtml("\uFEFF# Heading\n\nBody");
  assert.match(bomMd, /<h1[^>]*>Heading<\/h1>/);

  for (const sample of [
    "\uFEFF<!doctype html><html><head></head><body></body></html>",
    "x<html><head></head><body></body></html>",
    "<html><title>The <head> tag</title><body></body></html>",
    '<html lang=en"><body></body></html>',
  ]) {
    const out = preparePreviewHtml(sample, { kind: "html", baseHref: "https://file.vscode-resource.vscode-cdn.net/dir/", cspSource: "https://x" });
    const headAt = out.indexOf("<head>");
    const cspAt = out.indexOf("Content-Security-Policy");
    assert.ok(headAt >= 0 && cspAt > headAt, `CSP must sit inside <head> for: ${sample}`);
    assert.ok(!out.includes("<title><meta"), `CSP must not land inside <title> for: ${sample}`);
  }

  const baseTargetOnly = preparePreviewHtml('<html><head><base target="_blank"></head><body></body></html>', {
    kind: "html",
    baseHref: "https://file.vscode-resource.vscode-cdn.net/dir/",
    cspSource: "https://x",
  });
  assert.match(baseTargetOnly, /<base href="https:\/\/file\.vscode-resource\.vscode-cdn\.net\/dir\/">/);

  const busted = bustLocalAssetUrls('<script data-src="lazy.js" src="app.js"></script>', "7");
  assert.match(busted, /data-src="lazy\.js"/);
  assert.match(busted, /src="app\.js\?solder_r=7"/);
});

test("paste hardening: PowerShell comments starting after expression delimiters do not mask unmatched braces", () => {
  assert.equal(bracesBalance("Get-Item x |# note {\n}"), false);
  assert.equal(bracesBalance("foo (1)# {\n}"), false);
  assert.equal(bracesBalance("$x =# {\n}"), false);
  assert.equal(bracesBalance("$a = 1,# {\n}"), false);
  assert.equal(bracesBalance("if ($true) {\n  Write-Output a#b\n}"), true);
});

test("engine, assist, gateway, and lanes hardening", () => {
  // Trailing non-whitespace after a valid balanced prefix must not silently truncate writes.
  const badTool = parseArguments("write_file", '{"path":"a.py","content":"print("}")\nmore\n"}', false);
  assert.ok(badTool.problem);

  const badFence = parseReply('```tool\n{"tool":"write_file","path":"a.py","content":"print("}")\nprint(1)\n"}\n```');
  assert.notEqual(badFence.calls[0]?.args?.content, "print(");

  const badPy = parseReply('```tool_code\nwrite_file(path="a.py", content="say(")")\nrest\n")\n```');
  assert.ok(badPy.problem);

  // removeTurn clears agentsSeen when a removed tool message carried folder rules (`meta.keep`).
  const chat = /** @type {any} */ (Engine.newChat());
  chat.agentsSeen = ["sub/agents.md"];
  chat.messages.push(
    { role: "user", content: "read it" },
    { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "read_file", arguments: '{"path":"sub/a.js"}' } }] },
    { role: "tool", tool_call_id: "1", content: "hi", meta: { keep: "RULE" } },
  );
  removeTurn(chat, 0, true);
  assert.equal(chat.agentsSeen, undefined);

  // Streamed upfront prompt pre-hold must not emit a false "off" verdict on growing chats; requests buckets are ignored.
  const cd = new CacheDiscount();
  assert.equal(cd.record(30_000, 0, { bucket: "tokens", remaining: 976_000, used: 0 }, 30_000), null);
  assert.equal(cd.record(45_000, 28_000, { bucket: "tokens", remaining: 934_000, used: 0 }, 45_000), null);
  assert.equal(cd.record(60_000, 43_000, { bucket: "tokens", remaining: 903_000, used: 0 }, 60_000), null);
  assert.equal(cd.record(50_000, 45_000, { bucket: "requests", remaining: 999, used: 1 }, 50_000), null);
  // Impossible raw share (> 1.05) rejected.
  assert.equal(cd.record(50_000, 10_000, { bucket: "tokens", remaining: 999_000, used: 1 }, 50_000), null);

  // Pre-write transport resets are not marked uncertain.
  const gw = new GatewayClient({ endpoint: "https://gw.example.com/v1/chat/completions", apiKey: "k" });
  assert.equal(gw._transportFailure({ code: "ECONNRESET" }, false).uncertain, false);
  assert.equal(gw._transportFailure({ code: "ECONNRESET" }, true).uncertain, true);

  // Colliding tool-call index 0 with distinct IDs stays separate instead of concatenating names/args.
  const stream = new ChatStream(() => {});
  stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"path":"a.js"}' } }] } }] }));
  stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "read_file", arguments: '{"path":"b.js"}' } }] } }] }));
  assert.equal(stream.calls.size, 2);
  assert.equal(stream.calls.get(0)?.name, "read_file");

  // SseParser.end() flushes a buffered final [DONE] line lacking a trailing blank line.
  const sse = new SseParser(1024);
  sse.push(Buffer.from("data: [DONE]\n"));
  assert.deepEqual(sse.end(), ["[DONE]"]);

  // assistTwin requires a non-alphanumeric separator after the Assist prefix.
  assert.equal(assistTwin("model-10-tools", { assistModels: ["model-1"] }, ["model-1", "model-10-tools"]), "");
  assert.equal(assistTwin("model-1-tools", { assistModels: ["model-1"] }, ["model-1", "model-1-tools"]), "model-1");
});

test("terminal, review, key migration serialization, and concurrent zip export hardening", async () => {
  // Terminal failure snippet survives maxChars clipping.
  const termLines = Array.from({ length: 220 }, (_, i) => (i === 85 ? "Error: CRITICAL_FAIL_999 " + "x".repeat(80) : `line ${i} ` + "y".repeat(150)));
  const cut = truncateOutput(termLines.join("\n"));
  assert.match(cut.text, /CRITICAL_FAIL_999/);

  // move -> edit -> remove attributes removal back to pre-move path.
  const net = netChanges([
    { moved: true, from: "/w/a.js", fromShown: "a.js", path: "/w/b.js", shown: "b.js" },
    { path: "/w/b.js", shown: "b.js", backup: "/bk/1" },
    { removed: true, path: "/w/b.js", shown: "b.js", backup: "/bk/2" },
  ]);
  assert.equal(net.length, 1);
  assert.equal(net[0].kind, "removed");
  assert.equal(net[0].path, "/w/a.js");

  // Concurrent legacy key read vs replacement save for gateway B never leaks A's key to B.
  const backing = new Map([["k", "key-for-a"], ["k.gateway", "https://a.example.com"]]);
  let releaseFirstGet = () => {};
  let firstGetPaused = false;
  const secrets = {
    async get(/** @type {string} */ name) {
      const val = backing.get(name);
      if (name === "k" && !firstGetPaused) {
        firstGetPaused = true;
        await new Promise((r) => { releaseFirstGet = r; });
      }
      return val;
    },
    async store(/** @type {string} */ name, /** @type {string} */ value) { backing.set(name, value); },
    async delete(/** @type {string} */ name) { backing.delete(name); },
  };
  const reader = new SavedKey(secrets, "k", () => ({ endpoint: "https://b.example.com/v1/chat/completions", trusted: false }));
  const writer = new SavedKey(secrets, "k", () => ({ endpoint: "https://b.example.com/v1/chat/completions", trusted: false }));
  const readPromise = reader.get("https://b.example.com/v1/chat/completions");
  await writer.save("key-for-b", "https://b.example.com/v1/chat/completions");
  releaseFirstGet();
  assert.notEqual(await readPromise, "key-for-a");
  assert.equal(await writer.get("https://b.example.com/v1/chat/completions"), "key-for-b");

  // Concurrent writeZip calls targeting the same file use distinct exclusive temp files.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solder-zip-race-"));
  try {
    const out = path.join(dir, "bundle.zip");
    const [r1, r2] = await Promise.allSettled([
      writeZip(out, [{ name: "a.txt", data: Buffer.from("alpha".repeat(1000)) }]),
      writeZip(out, [{ name: "b.txt", data: Buffer.from("bravo".repeat(1000)) }]),
    ]);
    assert.ok(r1.status === "fulfilled" || r2.status === "fulfilled");
    const raw = fs.readFileSync(out);
    assert.equal(raw.readUInt32LE(0), 0x04034b50, "resulting zip starts with valid local file header");
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".part"));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
