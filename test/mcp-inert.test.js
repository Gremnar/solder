// @ts-check
"use strict";
/**
 * MCP stage 1 is inert (plan B2): with no transport registered, nothing anyone does today changes. These tests must
 * pass at the end of stage 1a and again at the end of 1b. The golden requests and previews in mcp-inert.golden.json
 * were recorded from the commit stage 1a was built on (e83a6dc), and are identical to those from 0a9d8c4.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");
const Module = /** @type {any} */ (require("node:module"));
const { SCENARIOS, STREAMS, previewsOf, fakeClient, hostOf, engineOf, chatOf, call } = require("./mcp-scenarios.js");
const { ChatStore, serializeChat } = require("../src/store.js");
const { TEXTS, TOOLS, MCP } = require("../src/prompt.js");
const { Policy, SETTINGS } = require("../src/policy.js");

const GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, "mcp-inert.golden.json"), "utf8"));

/** @param {string} prefix */
function temp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** @param {string} file */
const hashOf = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Any key named mcp, at any depth. @param {any} value @returns {boolean} */
function hasMcpKey(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasMcpKey);
  return Object.entries(value).some(([key, inner]) => /mcp/i.test(key) || hasMcpKey(inner));
}

// ------------------------------------------------------------------------------------------- 1. request bytes --

for (const [name, run] of Object.entries(SCENARIOS)) {
  test(`B2.1 request bytes: ${name} sends exactly the golden requests`, async () => {
    const sent = await run();
    const golden = GOLDEN.requests[name];
    assert.equal(sent.length, golden.length, "the same number of requests");
    sent.forEach((text, index) => assert.ok(text === golden[index], `request ${index + 1} of ${name} differs from the golden copy`));
  });
}

test("B2.1 the golden copy covers every scenario the plan names", () => {
  assert.deepEqual(Object.keys(GOLDEN.requests).sort(), Object.keys(SCENARIOS).sort());
  const tools = (/** @type {string} */ text) => (JSON.parse(text).tools || []).map((/** @type {any} */ t) => t.function.name);
  assert.ok(tools(GOLDEN.requests.toolRunTests[0]).includes("run") && tools(GOLDEN.requests.toolRunTests[0]).includes("run_tests"));
  assert.ok(!tools(GOLDEN.requests.toolNeither[0]).includes("run"));
  assert.ok(!tools(GOLDEN.requests.oldPinnedPrefix[0]).includes("run"), "an old pinned first line offers no run");
  assert.deepEqual(tools(GOLDEN.requests.assistChat[0]), [], "an Assist request carries no tools");
  assert.ok(!tools(GOLDEN.requests.workerChat[0]).includes("delegate"));
  for (const texts of Object.values(GOLDEN.requests)) for (const text of texts) assert.ok(!/mcp_/.test(text), "no wrapper anywhere");
});

// ------------------------------------------------------------------------------------------- 2. saved chats --

/** A chat as an earlier version saved it: tool calls and results, a pinned prefix, usage with its last reply. */
function savedChat() {
  return {
    id: "k1", title: "Saved", titleSource: "user", created: 1, updated: 2,
    usage: { tokens: 1234, requests: 3, prompt: 1000, cached: 200, output: 34, lastReply: { at: 5, epoch: 0, model: "model-a", prompt: 400, cached: 100, workers: true, tests: false, run: false } },
    model: "model-a", effort: "low", folder: "src", home: "C:\\work",
    cachePrefix: { epoch: 0, workerRules: 4, readOnly: false, hasDocs: true, hasGit: true, allowDelegate: true, system: "SYSTEM", liveHash: "0123456789abcdef", compactAt: 225000 },
    messages: [
      { role: "user", content: "(Wednesday, 4 November 2026, 14:05)\n\nLook", meta: { typed: "Look", chips: [], worked: 1200 } },
      { role: "assistant", content: "Looking.", tool_calls: [{ id: "a1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } },
        { id: "a2", type: "function", function: { name: "mcp_call", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a1", content: "1: x", meta: { name: "read_file", label: "read_file a.js", summary: "Read a.js · 1 line", failed: false, ms: 3 } },
      { role: "tool", tool_call_id: "a2", content: "no tool", meta: { name: "mcp_call", label: "mcp_call", summary: "Not run: mcp_call", failed: true, ms: 0 } },
      { role: "assistant", content: "Done." },
    ],
    compaction: null,
  };
}

test("B2.2 saved chats: loading and saving an existing chat leaves its file byte for byte as it was", async () => {
  const top = temp("solder-mcp-saved-");
  try {
    const store = new ChatStore(top);
    const file = store.file("k1");
    fs.writeFileSync(file, serializeChat(savedChat()).text, "utf8");
    const before = hashOf(file);
    const chat = store.load("k1");
    assert.ok(chat);
    await store.save(chat);
    assert.equal(hashOf(file), before);
    const fresh = new ChatStore(top);
    await fresh.save(/** @type {any} */ (fresh.load("k1")));
    assert.equal(hashOf(file), before, "and from another window's store");
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("B2.2 saved chats: a new turn saved through the store writes no MCP field anywhere", async () => {
  const top = temp("solder-mcp-turn-");
  try {
    const store = new ChatStore(top);
    const client = fakeClient([
      { content: "", calls: [call("t1", "read_file", { path: "a.js" }), call("t2", "mcp_tools", {})] },
      { content: "Done." },
    ]);
    const chat = chatOf({ id: "t1chat" });
    const host = hostOf({ extra: { save: (/** @type {any} */ c) => store.save(c) } });
    await engineOf(client, host, {}).ask(chat, "Look");
    const saved = JSON.parse(fs.readFileSync(store.file("t1chat"), "utf8"));
    assert.equal(saved.messages.length, 5);
    assert.ok(!hasMcpKey(saved), "no meta.mcp, no mcp field in usage or elsewhere");
    assert.ok(!("mcp" in saved.usage.lastReply));
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

/**
 * The limit of B2's "no new text" (review round 2, finding 5): it holds for chats with no MCP state. A stopped batch
 * left by a window that died recovers with today's texts when nothing in the chat is MCP's; a chat that already
 * carries MCP records (saved by a later version, or edited by hand) gets MCP's recovery texts, and a task record
 * Solder can't read makes the outcome unknown rather than "not sent".
 */
test("B2.2 saved chats: recovery adds no new text for a chat with no MCP state, and only for that one", () => {
  const top = temp("solder-mcp-recover-");
  try {
    const store = new ChatStore(top);
    /** @param {string} id @param {any} [task] @param {any} [reply] */
    const reload = (id, task, reply) => {
      fs.writeFileSync(store.file(id), JSON.stringify({ id, title: "Stopped", created: 1, updated: 2, usage: { tokens: 0 },
        batchOwner: { pid: process.pid, id: "a".repeat(32), guard: "lock" },
        messages: [{ role: "user", content: "Look", ...(task ? { meta: task } : {}) },
          { role: "assistant", content: "", ...(reply ? { meta: reply } : {}),
            tool_calls: [{ id: "x", type: "function", function: { name: "mcp_call", arguments: "{\"server\":\"s\",\"name\":\"lookup\",\"arguments\":{}}" } }] }] }));
      return /** @type {any} */ (new ChatStore(top).load(id)).messages[2];
    };
    const plain = reload("p1");
    assert.equal(plain.content, TEXTS.unknownOutcome, "no MCP state: today's recovery");
    assert.ok(!hasMcpKey(plain));
    const later = reload("p2", { mcp: { v: 2, attempts: { k: { call: "x", state: "sending", at: 3 } } } }, { mcp: { offered: 2 } });
    assert.notEqual(later.content, TEXTS.unknownOutcome, "MCP records from a later version: MCP's recovery texts");
    assert.equal(later.meta.mcp.state, "possibly");
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------------------------- 3. unsolicited wrappers --

/**
 * One turn whose first reply calls `calls`, with a host that records saves, approvals and any MCP hook touched.
 * @param {any[]} calls
 */
async function unsolicited(calls) {
  const client = fakeClient([{ content: "", calls }, { content: "Done." }]);
  const chat = chatOf();
  let saves = 0;
  /** @type {string[]} */
  const touched = [];
  const base = hostOf({ extra: { async save() { saves++; } } });
  const host = new Proxy(base, { get(target, key, receiver) {
    if (typeof key === "string" && /mcp/i.test(key)) touched.push(key);
    return Reflect.get(target, key, receiver);
  } });
  /** @type {any[]} */
  const events = [];
  const e = engineOf(client, host, {});
  e.emit = (/** @type {any} */ event) => events.push(event);
  await e.ask(chat, "Go");
  return { chat, saves, touched, events, sent: client.sent };
}

test("B2.3 unsolicited wrappers get exactly today's unknown-tool result, with no card, no extra save and no MCP traffic", async () => {
  const cases = [
    [call("u1", "mcp_tools", {})],
    [call("u1", "mcp_call", { server: "s1", name: "t", arguments: {} })],
    [call("u1", "read_file", { path: "a.js" }), call("u2", "mcp_call", { server: "s1", name: "t", arguments: {} }), call("u3", "mcp_tools", { server: "s1" })],
  ];
  for (const calls of cases) {
    const got = await unsolicited(calls);
    // The same reply with the wrappers renamed to a name no tool has: today's handling of any unknown tool.
    const control = await unsolicited(calls.map((c) => /^mcp_/.test(c.name) ? { ...c, name: c.name.replace(/^mcp_/, "nope_") } : c));
    for (const c of calls.filter((x) => /^mcp_/.test(x.name))) {
      const result = got.chat.messages.find((m) => m.role === "tool" && m.tool_call_id === c.id);
      assert.equal(result?.content, TEXTS.unknownTool(c.name, Object.keys(TOOLS)));
      assert.equal(result?.meta.summary, "Not run: " + c.name);
      assert.ok(!result?.meta.mcp);
    }
    const read = got.chat.messages.find((m) => m.role === "tool" && m.meta?.name === "read_file");
    if (calls.some((c) => c.name === "read_file")) assert.equal(read?.content, "read_file result for {\"path\":\"a.js\"}", "the other calls ran as today");
    assert.equal(got.events.filter((e) => e.type === "approval").length, 0, "no card");
    assert.equal(got.saves, control.saves, "no store write beyond today's");
    assert.deepEqual(got.touched, [], "no MCP hook was asked");
    assert.equal(got.sent.length, 2);
    assert.equal(control.sent.length, 2);
    assert.ok(control.sent[1].includes("nope_"), "the control's request names its unknown tools");
    assert.equal(control.sent[1].replaceAll("nope_", "mcp_"), got.sent[1], "the next request is byte for byte today's for an unknown tool");
  }
});

// -------------------------------------------------------------------------------------- 4. leftover MCP files --

/** Every fs and child_process call made while `work` runs, by name and first argument. @param {() => Promise<void>} work */
async function watched(work) {
  /** @type {{name: string, arg: string}[]} */
  const seen = [];
  /** @type {[any, string, any][]} */
  const saved = [];
  const wrap = (/** @type {any} */ owner, /** @type {string} */ name) => {
    const original = owner[name];
    if (typeof original !== "function") return;
    saved.push([owner, name, original]);
    owner[name] = function (/** @type {any[]} */ ...args) {
      seen.push({ name, arg: String(args[0] ?? "") });
      return original.apply(this, args);
    };
  };
  for (const name of Object.keys(fs)) if (/Sync$/.test(name)) wrap(fs, name);
  for (const name of ["readFile", "open", "stat", "lstat", "mkdir", "readdir", "writeFile", "rename", "rm", "unlink", "copyFile"]) {
    wrap(fs, name);
    wrap(fs.promises, name);
  }
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) wrap(childProcess, name);
  try { await work(); } finally { for (const [owner, name, original] of saved) owner[name] = original; }
  return seen;
}

test("B2.4 a leftover mcp folder with a later-version and a malformed profile file is never read or rewritten", async () => {
  const top = temp("solder-mcp-leftover-");
  try {
    const folder = path.join(top, "mcp");
    fs.mkdirSync(folder);
    const later = path.join(folder, "servers.json"), broken = path.join(folder, "servers.json.1.tmp");
    fs.writeFileSync(later, JSON.stringify({ v: 2, revision: "r9", servers: [{ id: "0123456789abcdef", url: "https://example.invalid/mcp" }] }));
    fs.writeFileSync(broken, "{not json");
    const hashes = [hashOf(later), hashOf(broken)];
    const times = [fs.statSync(later).mtimeMs, fs.statSync(broken).mtimeMs];
    const store = new ChatStore(top);
    const client = fakeClient([{ content: "", calls: [call("l1", "mcp_tools", {})] }, { content: "Done." }]);
    const chat = chatOf({ id: "leftover" });
    const seen = await watched(async () => {
      await engineOf(client, hostOf({ extra: { save: (/** @type {any} */ c) => store.save(c) } }), {}).ask(chat, "Go");
      store.load("leftover");
    });
    assert.deepEqual(seen.filter((s) => s.arg.toLowerCase().startsWith(folder.toLowerCase())), [], "nothing under the mcp folder was touched");
    assert.deepEqual([hashOf(later), hashOf(broken)], hashes);
    assert.deepEqual([fs.statSync(later).mtimeMs, fs.statSync(broken).mtimeMs], times);
    assert.deepEqual(fs.readdirSync(folder).sort(), ["servers.json", "servers.json.1.tmp"]);
    for (const text of client.sent) assert.ok(!text.includes("mcp_tools\",\"description"), "nothing offered");
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------------------------------------ 5. policy --

/** A policy read from these values, in the computer hive. @param {Record<string, any>} values */
async function policyOf(values) {
  const p = new Policy({ platform: "win32", read: async (key) => /^HKLM/.test(key) ? new Map(Object.entries(values)) : null });
  await p.refresh();
  return p;
}

/** Everything a policy decides, as one value to compare. @param {any} p */
function decided(p) {
  const user = { get: (/** @type {string} */ _name, /** @type {any} */ fallback) => fallback, update: async () => {} };
  const config = p.wrap(user);
  return JSON.stringify({
    values: [...p.values], error: p.error, problems: p.problems, names: p.names, docs: p.allowUserDocs, skills: p.allowUserSkills,
    rules: p.orgRules, feedback: p.feedbackAddress,
    locked: Object.keys(SETTINGS).map((name) => [name, p.locked(name), config.get(name, "(default)")]),
  });
}

test("B2.5 AllowMcp 0, malformed or out of range leaves every other policy decision as it was", async () => {
  const bases = [
    { Endpoint: "https://gw.example.invalid/v1/chat/completions", Model: "model-a", ReadOnly: 0, AllowRun: 1, AllowTestRuns: 1 },
    { ReadOnly: 1, AllowRun: 0 },
    { AllowRun: "bad" },
    {},
  ];
  for (const base of bases) {
    const plain = decided(await policyOf(base));
    for (const value of [0, 1, 2, "bad", "", ["x"]]) {
      const p = await policyOf({ ...base, AllowMcp: value });
      assert.equal(decided(p), plain, `AllowMcp=${JSON.stringify(value)} with ${JSON.stringify(base)}`);
      assert.equal(p.error, "");
      assert.ok(!p.problems.some((problem) => /^AllowMcp/i.test(problem) && /^(AllowRun|AllowTestRuns|ReadOnly):/.test(problem)));
      assert.equal(p.problems.filter((problem) => /^(AllowRun|AllowTestRuns|ReadOnly):/.test(problem)).length,
        JSON.parse(plain).problems.filter((/** @type {string} */ problem) => /^(AllowRun|AllowTestRuns|ReadOnly):/.test(problem)).length);
    }
  }
});

test("B2.5 readOnly() and Solder's own fail-closed handling are the same with AllowMcp set", () => {
  const api = { workspace: { getConfiguration: () => ({ get: (/** @type {string} */ name, /** @type {any} */ fallback) => name === "readOnly" ? false : fallback,
    inspect: () => undefined }) } };
  const load = Module._load;
  Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
  /** @type {any} */
  let config;
  try { config = require("../src/config.js"); } finally { Module._load = load; }
  const { policy } = require("../src/policy.js");
  const runs = (/** @type {Record<string, any>} */ raw, /** @type {string} */ error) => {
    policy.apply(new Map(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v])), error);
    return [config.readOnly(), policy.error, [...policy.problems]];
  };
  try {
    for (const error of ["", "unreadable"]) {
      for (const raw of [{}, { ReadOnly: 0 }, { ReadOnly: 1 }, { ReadOnly: "bad" }]) {
        const plain = runs(raw, error);
        for (const value of [0, "bad", 7]) assert.deepEqual(runs({ ...raw, AllowMcp: value }, error), plain);
      }
    }
  } finally { policy.apply(new Map(), ""); }
});

// ---------------------------------------------------------------------------------------- 6. no process or file --

test("B2.6 preparing and sending requests runs no program, creates no folder and makes no synchronous read", async () => {
  const top = temp("solder-mcp-process-");
  try {
    const seen = await watched(async () => {
      await SCENARIOS.toolNeither();
      await SCENARIOS.toolRunTests();
      await SCENARIOS.planTurn();
    });
    assert.deepEqual(seen.filter((s) => /^(spawn|exec|fork)/.test(s.name)), [], "no reg.exe or any other program");
    assert.deepEqual(seen.filter((s) => /mkdir/i.test(s.name)), [], "no folder made");
    assert.deepEqual(seen.filter((s) => /Sync$/.test(s.name)), [], "no synchronous file access");
    assert.ok(!fs.existsSync(path.join(top, "mcp")));
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("B2.6 the manager stage 1 ships offers nothing and does no file or process work", async () => {
  const { createManager } = require("../src/mcp.js");
  const { decodeWrapper } = require("../src/mcp-json.js");
  const { MCP } = require("../src/prompt.js");
  const seen = await watched(async () => {
    const manager = createManager();
    assert.equal(manager.capable(), false);
    assert.equal(manager.offered({ eligible: true }), 0);
    const decoded = decodeWrapper("mcp_call", "{\"server\":\"s\",\"name\":\"t\",\"arguments\":{}}", {});
    assert.deepEqual(manager.prepare({ chatId: "c1", callId: "x", decoded, conditions: {} }), { refusal: MCP.unavailable });
    assert.equal(await manager.connect("s"), false);
    assert.deepEqual(manager.secrets(), []);
    manager.withdraw("all", "stopped");
    manager.dispose();
  });
  assert.deepEqual(seen, [], "no file read or written, no folder made, no program run");
});

// ------------------------------------------------------------------------------------------- 7. native tools --

test("B2.7 native tools ask about and refuse nothing new, in Solder's global storage or above it", async () => {
  const api = {
    Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) }, FileType: { File: 1, Directory: 2 }, env: { appRoot: "" },
    languages: { onDidChangeDiagnostics: () => ({ dispose() {} }), getDiagnostics: () => [] },
    workspace: { textDocuments: [], workspaceFolders: [], getConfiguration: () => ({ get: (/** @type {string} */ _k, /** @type {any} */ d) => d }) },
    window: {},
  };
  const load = Module._load;
  Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
  /** @type {any} */
  let WorkspaceTools;
  try { ({ WorkspaceTools } = require("../src/tools.js")); } finally { Module._load = load; }
  const top = temp("solder-mcp-tools-");
  try {
    // The workspace is the profile folder itself, so Solder's global storage and its mcp folder are inside it.
    const storage = path.join(top, "globalStorage", "gremnar.solder");
    const mcp = path.join(storage, "mcp");
    fs.mkdirSync(mcp, { recursive: true });
    fs.writeFileSync(path.join(mcp, "servers.json"), "{\"v\":1,\"revision\":\"r1\",\"servers\":[]}");
    fs.writeFileSync(path.join(top, "a.js"), "x\n");
    const tools = new WorkspaceTools({ globalStorageUri: { fsPath: storage }, subscriptions: [] });
    tools.roots = () => [top];
    tools._pruned = Date.now();
    const targets = [mcp, path.join(mcp, "servers.json"), storage, path.dirname(storage), top];
    /** @type {any[]} */
    const asked = [];
    for (const target of targets) {
      const rel = path.relative(top, target) || ".";
      for (const [name, args] of /** @type {[string, any][]} */ ([
        ["read_file", { path: rel }], ["search", { query: "x", path: rel }], ["symbols", { path: rel }], ["problems", { path: rel }],
        ["changes", { path: rel }], ["remove_item", { path: rel }], ["move_item", { from: rel, to: "moved" }], ["move_item", { from: "a.js", to: rel + "/" }],
      ])) asked.push([name, rel.replace(/\\/g, "/"), tools.needsApproval(name, args)]);
    }
    // Today's answers: nothing inside the workspace is asked about, apart from a deletion, which always asks.
    for (const [name, rel, reason] of asked) {
      if (name === "remove_item") assert.equal(typeof reason, "string", `${name} ${rel} asks, as it always does`);
      else assert.equal(reason, null, `${name} ${rel}: no new question`);
    }
    tools.dispose?.();
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

// -------------------------------------------------------------------------------------- 8. streaming previews --

for (const [name, events] of Object.entries(STREAMS)) {
  test(`B2.8 streaming previews: ${name} shows each path at the same piece as before`, () => {
    assert.deepEqual(previewsOf(events), GOLDEN.previews[name]);
  });
}

/**
 * Where previews did move, and why (review round 2, finding 7). B3.2 shows a path only once a call's name is whole
 * and is a file tool's, so an MCP wrapper's arguments are never shown as a path. That rule moves the preview in the
 * cases below, none of which the golden streams hold. Each is listed with what the base (e83a6dc) showed, piece by
 * piece, and what is shown now. Nothing about how calls are rebuilt or run changed.
 */
const MOVED = /** @type {[string, any[][], string[][], string[][]][]} */ ([
  ["a file tool's name in two pieces, arguments with the first (read_ then file)",
    [[{ index: 0, id: "a", function: { name: "read_", arguments: "{\"path\":\"a\"}" } }], [{ index: 0, function: { name: "file", arguments: "" } }]],
    [["a"], ["a"]], [[""], ["a"]]],
  ["arguments before any name, then the name",
    [[{ index: 0, id: "a", function: { arguments: "{\"path\":\"a\"}" } }], [{ index: 0, function: { name: "read_file" } }]],
    [["a"], ["a"]], [[""], ["a"]]],
  ["a tool that isn't a file tool, with an argument named path (delegate; the panel ignores it)",
    [[{ index: 0, id: "a", function: { name: "delegate", arguments: "{\"path\":\"a\",\"role\":\"x\"}" } }]], [["a"]], [[""]]],
  ["an MCP wrapper with an argument named path", [[{ index: 0, id: "a", function: { name: "mcp_call", arguments: "{\"path\":\"a\"}" } }]], [["a"]], [[""]]],
]);
for (const [what, events, base, now] of MOVED) {
  test(`B2.8 streaming previews that moved, on purpose: ${what}`, () => {
    const { ChatStream } = require("../src/gateway.js");
    /** @type {string[][]} */
    const seen = [];
    const stream = new ChatStream(() => {}, (/** @type {any[]} */ calls) => seen.push(calls.map((c) => c.path)));
    events.forEach((pieces, n) => stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: pieces }, ...(n === events.length - 1 ? { finish_reason: "tool_calls" } : {}) }] })));
    assert.deepEqual(seen, now);
    assert.notDeepEqual(base, now, "the base showed the path earlier");
  });
}

test("B2.2 an unoffered reply that died mid-batch is settled by the engine with today's text, never MCP's recovery (E22)", async () => {
  /** @param {string} name */
  const settled = async (name) => {
    const client = fakeClient([{ content: "Carrying on." }]);
    const chat = chatOf({ limitHit: true, messages: [
      { role: "user", content: "Look", meta: { mcp: { v: 1, attempts: { k: { call: "x", state: "sending", at: 3 } } } } },
      { role: "assistant", content: "", tool_calls: [{ id: "x", type: "function", function: { name, arguments: "{\"server\":\"s\",\"name\":\"lookup\",\"arguments\":{}}" } }] },
    ] });
    await engineOf(client, hostOf(), {}).resume(chat);
    return { result: chat.messages[2], sent: client.sent[0] };
  };
  // Even with a task record that names this call: the reply didn't offer wrappers, so it isn't MCP's to recover.
  const got = await settled("mcp_call");
  const control = await settled("nope_call");
  assert.equal(got.result.role, "tool");
  assert.ok(!hasMcpKey(got.result), "no MCP field on the result");
  assert.equal(JSON.stringify(control.result).replaceAll("nope_", "mcp_"), JSON.stringify(got.result), "the same result as any unknown tool's");
  assert.equal(control.sent.replaceAll("nope_", "mcp_"), got.sent, "and the same request");
  assert.ok(![MCP.possibly, MCP.notSent].includes(got.result.content), "not MCP's recovery text");
});
