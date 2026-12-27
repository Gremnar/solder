// @ts-check
"use strict";
// Regression tests for repeated rejected memory operations (#3) and equivalent Windows paths /
// multi-word inline commands in automatic memory (#14).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const tempFolder = require("./temp-folder.js");
const { Engine } = require("../src/engine.js");
const { Knowledge, scopes, digest } = require("../src/knowledge.js");
const { ProjectMemory } = require("../src/memory.js");
const { MEMORY, systemPrompt } = require("../src/prompt.js");

const ENDPOINT = "https://example.invalid/v1";

/** Build a minimal offline ProjectMemory + Knowledge fixture in isolated TEMP. */
function fixture() {
  const root = tempFolder("solder-memaudit-");
  const ws = path.join(root, "ws");
  const storage = path.join(root, "know");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  const appFile = path.join(ws, "src", "app.ps1");
  fs.writeFileSync(appFile, 'Write-Host "PowerShell 5.1"\n# Retire old-driver finding\n');
  const know = new Knowledge(storage);
  const scope = scopes({ roots: [ws], chat: Engine.newChat(), storage, trusted: true, remote: false }, true)[0];
  let dirty = /** @type {string[]} */ ([]);
  const settings = { model: "model-a", compactAt: 225_000, maxRounds: 0, cacheDiscount: "on", automaticMemory: true, readOnly: false };
  const clientObj = { id: "c1" };
  const panel = {
    settings: () => settings,
    client: () => clientObj,
    knowledgeRecipient: () => JSON.stringify({ endpoint: ENDPOINT }),
    store: { removed: new Set(), changedElsewhere: () => false, currentOnDisk: () => true },
    promptContext: () => ({ rules: "", instructions: [] }),
  };
  const ui = { store: know, panel, gate: () => {}, choices: () => [scope], dirty: () => dirty, api: {} };
  const pm = new ProjectMemory(ui);
  const state = pm.read(scope);
  state.endpoint = digest(ENDPOINT);
  state.grant = "g1";
  pm.write(scope, state);
  return { root, ws, appFile, scope, pm, settings, setDirty: (/** @type {string[]} */ d) => { dirty = d; } };
}

test("#3: repeated rejected memory operations suspend after 3 rejections under unlimited rounds and let the model finish", async () => {
  const f = fixture();
  const requests = /** @type {any[]} */ ([]);
  const chat = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "Reject loop" };
  const run = { id: chat.id, chat, tools: {} };
  const host = {
    systemPrompt: async () => systemPrompt({ workspace: f.ws }),
    save: async () => {},
    needsApproval: () => null,
    runTool: async () => ({ output: "ok", summary: "ok" }),
    /** @type {any} */
    memory: null,
  };
  let step = 0;
  const eng = new Engine({
    settings: () => f.settings,
    host,
    client: {
      async reply(req) {
        requests.push(req);
        step++;
        if (step <= 3) {
          return {
            content: "",
            calls: [{ id: "m" + step, name: "memory_commit", arguments: JSON.stringify({ scope: "project", action: "create", topic: "bad-ev", text: "Guess.", path: "missing.js" }) }],
            finishReason: "tool_calls",
            usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
          };
        }
        return { content: "Finished answering without memory.", calls: [], finishReason: "stop", usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } };
      },
    },
    onEvent: () => {},
  });
  host.memory = f.pm.start(run, "Check the script");
  await eng.ask(chat, "Check the script");
  assert.equal(requests.length, 4);
  assert.equal(chat.messages.at(-1)?.content, "Finished answering without memory.");
  const req4Tools = (requests[3].tools || []).map((/** @type {any} */ t) => t.function.name);
  assert.ok(!req4Tools.some((/** @type {string} */ n) => n.startsWith("memory_")), "memory tools withdrawn after suspension");
  assert.match(JSON.stringify(requests[3].messages), new RegExp(MEMORY.suspended.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  // Contrasting stubborn model that still calls memory_commit after suspension: stops cleanly instead of spinning.
  const chat2 = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "Stubborn" };
  const run2 = { id: chat2.id, chat: chat2, tools: {} };
  let stubbornReqs = 0;
  const errors = /** @type {string[]} */ ([]);
  const host2 = { ...host, memory: null };
  const eng2 = new Engine({
    settings: () => f.settings,
    host: host2,
    client: {
      async reply() {
        stubbornReqs++;
        return {
          content: "",
          calls: [{ id: "s" + stubbornReqs, name: "memory_commit", arguments: JSON.stringify({ scope: "project", action: "create", topic: "bad-ev", text: "Guess.", path: "missing.js" }) }],
          finishReason: "tool_calls",
          usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
        };
      },
    },
    onEvent: (e) => { if (e.type === "error") errors.push(e.message); },
  });
  host2.memory = f.pm.start(run2, "Check the script");
  await eng2.ask(chat2, "Check the script");
  assert.equal(stubbornReqs, 4, "bounded at 4 requests instead of spinning forever");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /unavailable memory/);
});

test("#3: productive search-miss -> revised search -> read -> commit and fresh read_file recovery still succeed", async () => {
  const f = fixture();
  const state = f.pm.read(f.scope);
  f.pm.write(f.scope, state, { next: { topic: "indent-style", kind: "Decision", text: "Use spaces for indentation.", source: null, updated: Date.now() } });

  // Productive multi-step sequence: miss -> hit -> read -> replace commit -> answer.
  const chat = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "Productive" };
  const run = { id: chat.id, chat, tools: {} };
  const host = {
    systemPrompt: async () => systemPrompt({ workspace: f.ws }),
    save: async () => {},
    needsApproval: () => null,
    runTool: async () => ({ output: "ok", summary: "ok" }),
    /** @type {any} */
    memory: null,
  };
  let ref = "";
  let step = 0;
  const eng = new Engine({
    settings: () => f.settings,
    host,
    client: {
      async reply(req) {
        req.onDispatch?.();
        step++;
        const wire = req.messages.map((/** @type {any} */ m) => typeof m.content === "string" ? m.content : "").join("\n");
        const match = /"ref":"([a-f0-9]+)"/.exec(wire);
        if (match) ref = match[1];
        if (step === 1) return { content: "", calls: [{ id: "s1", name: "memory_search", arguments: JSON.stringify({ scope: "project", query: "whitespace" }) }], finishReason: "tool_calls", usage: { total_tokens: 100 } };
        if (step === 2) return { content: "", calls: [{ id: "s2", name: "memory_search", arguments: JSON.stringify({ scope: "project", query: "indentation" }) }], finishReason: "tool_calls", usage: { total_tokens: 100 } };
        if (step === 3) return { content: "", calls: [{ id: "s3", name: "memory_read", arguments: JSON.stringify({ scope: "project", topic: "indent-style" }) }], finishReason: "tool_calls", usage: { total_tokens: 100 } };
        if (step === 4) return { content: "", calls: [{ id: "s4", name: "memory_commit", arguments: JSON.stringify({ scope: "project", action: "replace", ref, text: "Use tabs for indentation instead of spaces." }) }], finishReason: "tool_calls", usage: { total_tokens: 100 } };
        return { content: "Updated to tabs.", calls: [], finishReason: "stop", usage: { total_tokens: 100 } };
      },
    },
    onEvent: () => {},
  });
  host.memory = f.pm.start(run, "Switch to tabs for indentation instead of spaces.");
  await eng.ask(chat, "Switch to tabs for indentation instead of spaces.");
  host.memory.finish();
  assert.equal(step, 5);
  assert.equal(f.pm.read(f.scope).facts.find(x => x.topic === "indent-style")?.text, "Use tabs for indentation instead of spaces.");

  // Fresh read_file evidence resets rejection suspension and allows a valid finding commit.
  const chat2 = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "Recover" };
  const run2 = { id: chat2.id, chat: chat2, tools: {} };
  const host2 = {
    systemPrompt: async () => systemPrompt({ workspace: f.ws }),
    save: async () => {},
    needsApproval: () => null,
    runTool: async () => {
      run2.tools.observeRead(f.appFile, "src/app.ps1", 1, fs.readFileSync(f.appFile, "utf8"), '1\tWrite-Host "PowerShell 5.1"');
      return { output: '1\tWrite-Host "PowerShell 5.1"', summary: "Read src/app.ps1" };
    },
    /** @type {any} */
    memory: null,
  };
  let step2 = 0;
  const eng2 = new Engine({
    settings: () => f.settings,
    host: host2,
    client: {
      async reply(req) {
        req.onDispatch?.();
        step2++;
        if (step2 <= 3) return { content: "", calls: [{ id: "r" + step2, name: "memory_commit", arguments: JSON.stringify({ scope: "project", action: "create", topic: "ps-ver", text: "App targets PowerShell 5.1.", path: "src/app.ps1" }) }], finishReason: "tool_calls", usage: { total_tokens: 100 } };
        if (step2 === 4) return { content: "", calls: [{ id: "rf", name: "read_file", arguments: JSON.stringify({ path: "src/app.ps1" }) }], finishReason: "tool_calls", usage: { total_tokens: 100 } };
        if (step2 === 5) return { content: "", calls: [{ id: "mc", name: "memory_commit", arguments: JSON.stringify({ scope: "project", action: "create", topic: "ps-ver", text: "App targets PowerShell 5.1.", path: "src\\app.ps1" }) }], finishReason: "tool_calls", usage: { total_tokens: 100 } };
        return { content: "Verified and noted.", calls: [], finishReason: "stop", usage: { total_tokens: 100 } };
      },
    },
    onEvent: () => {},
  });
  host2.memory = f.pm.start(run2, "Check PowerShell target");
  await eng2.ask(chat2, "Check PowerShell target");
  host2.memory.finish();
  assert.equal(step2, 6);
  assert.equal(f.pm.read(f.scope).facts.find(x => x.topic === "ps-ver")?.text, "App targets PowerShell 5.1.");
});

test("#14: equivalent Windows paths within verified scope and multi-word inline commands work while preserving protections", async () => {
  const f = fixture();
  const startTurn = async (/** @type {string} */ question) => {
    const chat = Engine.newChat();
    const run = { id: chat.id, chat, tools: {} };
    const turn = f.pm.start(run, question);
    chat.messages.push({ role: "user", content: question, meta: { typed: question } });
    await turn.recall(new AbortController().signal);
    return { run, turn };
  };

  // Equivalent relative paths against verified read_file source.
  for (const variant of ["src\\app.ps1", "./src/app.ps1", ".\\src\\app.ps1", ...(process.platform === "win32" ? ["Src/App.ps1"] : [])]) {
    const { run, turn } = await startTurn("Check PowerShell target");
    run.tools.observeRead(f.appFile, "src/app.ps1", 1, fs.readFileSync(f.appFile, "utf8"), '1\tWrite-Host "PowerShell 5.1"');
    const res = turn.learn({ scope: "project", action: "create", topic: "ps-target", text: "App targets PowerShell 5.1.", path: variant });
    assert.equal(res, MEMORY.staged, `expected staged for ${variant}, got ${res}`);
  }

  // Contrasting path controls: traversal, absolute, UNC, unread, dirty, and changed file all stay rejected.
  for (const badPath of ["../app.ps1", "src/../src/app.ps1", f.appFile, "\\\\server\\share\\src\\app.ps1", "src/unread.ps1"]) {
    const { run, turn } = await startTurn("Check PowerShell target");
    run.tools.observeRead(f.appFile, "src/app.ps1", 1, fs.readFileSync(f.appFile, "utf8"), '1\tWrite-Host "PowerShell 5.1"');
    assert.equal(turn.learn({ scope: "project", action: "create", topic: "ps-target", text: "App targets PowerShell 5.1.", path: badPath }), MEMORY.evidence, badPath);
  }
  {
    const { run, turn } = await startTurn("Check PowerShell target");
    run.tools.observeRead(f.appFile, "src/app.ps1", 1, fs.readFileSync(f.appFile, "utf8"), '1\tWrite-Host "PowerShell 5.1"');
    f.setDirty([f.appFile]);
    assert.equal(turn.learn({ scope: "project", action: "create", topic: "ps-target", text: "App targets PowerShell 5.1.", path: "src\\app.ps1" }), MEMORY.evidence, "dirty file rejected");
    f.setDirty([]);
    fs.writeFileSync(f.appFile, 'Write-Host "Changed"\n');
    assert.equal(turn.learn({ scope: "project", action: "create", topic: "ps-target", text: "App targets PowerShell 5.1.", path: "src\\app.ps1" }), MEMORY.evidence, "changed file rejected");
  }

  // Multi-word inline commands in clear user rules stage cleanly.
  for (const [question, text] of [
    ["Always run unit tests with `npm test`.", "Always run unit tests with npm test."],
    ["Always build releases with `dotnet build -c Release`.", "Always build releases with dotnet build -c Release."],
    ["Always run `node --test test/app.test.js` before committing.", "Always run node --test test/app.test.js before committing."],
  ]) {
    const { turn } = await startTurn(question);
    assert.equal(turn.learn({ scope: "project", action: "create", topic: "test-cmd", text }), MEMORY.staged, question);
  }

  // Contrasting quote, paste, code-block, shell-operator, standalone-code, private-data and pin protections.
  for (const bad of [
    "> Always run unit tests with `npm test`.",
    '"Always run unit tests with `npm test`."',
    "Alice: Always run unit tests with `npm test`.",
    "Always run unit tests with ```\nnpm test\n```.",
    "Always run unit tests with `npm test | tee out.log`.",
    "Always run unit tests with `npm test; exit 0`.",
    "`Always run unit tests with npm test.`",
    "Review this:\nAlways run unit tests with `npm test`.",
    "Always fetch from `https://internal.example/api`.",
  ]) {
    const { turn } = await startTurn(bad);
    assert.equal(turn.learn({ scope: "project", action: "create", topic: "test-cmd", text: "Always run unit tests with npm test." }), MEMORY.evidence, bad);
  }

  // Pinned manual edit stays protected against replacement with an inline command rule.
  const state = f.pm.read(f.scope);
  f.pm.write(f.scope, state, { next: { topic: "unit-tests", kind: "Decision", text: "Run unit tests with pytest.", pinned: true, source: null, updated: Date.now() } });
  const { turn } = await startTurn("Always run unit tests with `npm test`.");
  assert.equal(turn.learn({ scope: "project", action: "create", topic: "new-tests", text: "Always run unit tests with npm test." }), MEMORY.protected);
});
