// @ts-check
"use strict";
/**
 * MCP in the panel (plan B1, B3.1): a manager with an empty registry answers every hook "not offered" or refuses; an MCP card is decided only through MCP's own branch, from that card, in its own chat, on
 * screen, and its ticket never reaches the webview; Edit and Delete ask first when they'd take out an MCP call whose
 * outcome is unknown or that reported an error.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));
const { MCP } = require("../src/prompt.js");
const { decodeWrapper } = require("../src/mcp-json.js");

/** Every temporary folder this file makes, removed when its tests are done. @type {string[]} */
const temps = [];
test.after(() => { for (const dir of temps) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still held: left for the system */ } } });
const temp = (/** @type {string} */ prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(dir); return dir; };

/** @type {any[][]} */
const warnings = [];
/** @type {any} */
let warningAnswer;
/** Settings the mock VS Code holds ("section.key"), and who hears of a change. @type {Map<string, any>} */
const settings = new Map();
/** @type {((event: any) => void)[]} */
const listeners = [];
/** What the next input box does. @type {(options: any, token?: any) => Promise<string | undefined>} */
let inputBox = async () => undefined;
const editor = /** @type {any} */ ({
  workspace: { isTrusted: true, textDocuments: [],
    getConfiguration: (/** @type {string} */ section = "") => ({
      get: (/** @type {string} */ key, /** @type {any} */ d) => settings.has(`${section}.${key}`) ? settings.get(`${section}.${key}`) : d,
      inspect: () => ({}),
      update: async (/** @type {string} */ key, /** @type {any} */ value) => {
        const name = `${section}.${key}`;
        if (value === undefined) settings.delete(name); else settings.set(name, value);
        for (const listener of listeners) listener({ affectsConfiguration: (/** @type {string} */ k) => name === k || name.startsWith(k + ".") });
      },
    }),
    onDidChangeConfiguration: (/** @type {any} */ listener) => { listeners.push(listener); return { dispose() {} }; } },
  window: { showInformationMessage() {}, showWarningMessage: async (/** @type {any[]} */ ...args) => { warnings.push(args); return warningAnswer; },
    showInputBox: (/** @type {any} */ options, /** @type {any} */ token) => inputBox(options, token) },
  CancellationTokenSource: class {
    constructor() { /** @type {(() => void)[]} */ const heard = []; this.heard = heard; this.token = { onCancellationRequested: (/** @type {() => void} */ f) => { heard.push(f); return { dispose() {} }; } }; }
    cancel() { for (const f of this.heard) f(); }
    dispose() {}
  },
  commands: { executeCommand: async () => {} }, env: {}, ConfigurationTarget: { Global: 1 },
  Uri: { file: (/** @type {string} */ fsPath) => ({ scheme: "file", fsPath }) },
});
const original = Module._load;
Module._load = function (/** @type {string} */ name, /** @type {any[]} */ ...rest) {
  return name === "vscode" ? editor : original.call(this, name, ...rest);
};
/** @type {any} */
let loaded;
try { loaded = { ...require("../src/panel.js"), ...require("../src/store.js"), ...require("../src/mcp.js"), ...require("../src/mcp-panel.js") }; }
finally { Module._load = original; }
const { SolderPanel, ChatStore, createManager, createMcp } = loaded;
const { startServer } = require("./mcp-server.js");

test("panel: with the empty registry every MCP hook answers not offered or refuses", async () => {
  const dir = temp("solder-mcp-panel-");
  const panel = Object.assign(Object.create(SolderPanel.prototype), { mcp: createManager(), store: new ChatStore(dir), settings: () => ({ model: "model-a" }) });
  const hooks = panel.mcpHooks();
  assert.equal(panel.mcp.capable(), false);
  assert.equal(panel.mcp.offered({ eligible: true }), 0);
  assert.deepEqual(hooks.secrets(), []);
  assert.deepEqual(hooks.tools({}), { output: MCP.unavailable, summary: "MCP · list tools · unavailable", failed: true });
  const decoded = decodeWrapper("mcp_call", "{\"server\":\"s\",\"name\":\"t\",\"arguments\":{}}", {});
  assert.deepEqual(hooks.prepare({ chatId: "c1", callId: "x", decoded, conditions: {} }), { refusal: MCP.unavailable });
  assert.equal(hooks.withdraw("all", "stopped"), 0);
  assert.equal(hooks.atContext({ id: "c1" }, "0".repeat(64)), false);
  assert.match(hooks.context({ messages: [] }).hash, /^[0-9a-f]{64}$/);
  // A panel made without one (as some tests make it) still answers.
  const bare = Object.create(SolderPanel.prototype).mcpHooks();
  assert.deepEqual(bare.secrets(), []);
  assert.equal(bare.withdraw("all", "stopped"), 0);
  assert.equal(fs.readdirSync(dir).includes("mcp"), false, "no MCP folder");
});

/** A panel with one run whose MCP card waits. @param {string} onScreen the chat on screen */
function withCard(onScreen = "c1") {
  /** @type {any[]} */
  const decided = [];
  let generic = 0;
  const run = { id: "c1", interactive: true, chat: { id: "c1", title: "Example" }, approvals: [], live: "", engine: { decide: () => { generic++; } } };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    chat: { id: onScreen, title: "Example", messages: [] },
    runs: { get: (/** @type {string} */ id) => (id === "c1" ? run : null), ids: () => ["c1"] },
    mcp: { decide: (/** @type {any[]} */ ...args) => { decided.push(args); return true; } },
    log: { event() {} }, post() {}, postLive() {}, notifyAway() {}, updateStatusBar() {}, _itemsGen: 0, editing: new Set(),
    view: { visible: true },
  });
  panel.onEvent({ type: "approval", kind: "mcp", chat: "c1", id: "card1", ticket: "secret-ticket", name: "mcp_call", label: "MCP · t on s", server: "s", tool: "t", display: "{}", marks: [] }, run);
  return { panel, run, decided, generic: () => generic };
}

test("panel: an MCP card's ticket stays in the extension host; the webview's copy has only the card's ID", () => {
  const { run } = withCard();
  assert.equal(run.approvals.length, 1);
  assert.equal("ticket" in run.approvals[0], false);
  assert.equal(JSON.stringify(run.approvals).includes("secret-ticket"), false);
  assert.equal(run.mcpTickets.get("card1"), "secret-ticket");
});

test("panel: Run once and Skip go through MCP's own branch, from that card, in its own chat, on screen", async () => {
  const on = withCard();
  await on.panel.onMessage({ type: "decide", id: "card1", chatId: "c1", decision: "allow" });
  assert.deepEqual(on.decided, [["secret-ticket", "run", { cardId: "card1", chatOnScreen: true }]]);
  assert.equal(on.generic(), 0, "never the generic decide");
  await on.panel.onMessage({ type: "decide", id: "card1", chatId: "c1", decision: "decline" });
  assert.deepEqual(on.decided[1], ["secret-ticket", "skip", { cardId: "card1", chatOnScreen: true }]);
  await on.panel.onMessage({ type: "decide", id: "card1", chatId: "c1", decision: "always" });
  await on.panel.onMessage({ type: "decide", id: "other", chatId: "c1", decision: "allow" });
  assert.equal(on.decided.length, 2, "an answer that isn't Run once or Skip, or another card, does nothing");
  assert.equal(on.generic(), 0);

  const away = withCard("c2");
  await away.panel.onMessage({ type: "decide", id: "card1", chatId: "c1", decision: "allow" });
  assert.deepEqual(away.decided, [["secret-ticket", "run", { cardId: "card1", chatOnScreen: false }]], "the manager ignores a click off screen");

  const done = withCard();
  done.panel.onEvent({ type: "approval-done", chat: "c1", id: "card1", decision: "run" }, done.run);
  assert.equal(done.run.mcpTickets.has("card1"), false);
});

/** A chat whose first task holds an MCP call in `state`. @param {string} state */
function chatWithMcp(state) {
  return { id: "c1", title: "Example", titleSource: "user", messages: [
    { role: "user", content: "Look it up.", meta: { typed: "Look it up." } },
    { role: "assistant", content: "", tool_calls: [{ id: "m1", type: "function", function: { name: "mcp_call", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "m1", content: "…", meta: { name: "mcp_call", mcp: { key: "k", state } } },
    { role: "assistant", content: "Done." },
  ] };
}

test("panel: Edit and Delete ask first when they'd take out an MCP call whose outcome is unknown or that reported an error", async () => {
  for (const [state, asks] of [["possibly", true], ["error", true], ["withheld", true], ["done", false], ["unsent", false]]) {
    warnings.length = 0;
    warningAnswer = undefined;
    const chat = chatWithMcp(String(state));
    const before = JSON.stringify(chat);
    const panel = Object.assign(Object.create(SolderPanel.prototype), { chat, isChatBusy: () => false, editing: new Set() });
    await panel.changeMessage(false, 0);
    assert.equal(JSON.stringify(chat), before, String(state));
    const asked = warnings.some((w) => w[0] === "This removes an MCP call whose outcome is unknown or that reported an error. The server may have acted, and the chat will no longer show it. Remove anyway?");
    assert.equal(asked, asks, String(state));
    if (asks) assert.deepEqual(warnings[0].slice(1), [{ modal: true }, "Remove"]);
  }
});

test("panel: a pending step for a wrapper its reply offered shows the checked MCP label, never the generic decoder's; an unoffered one keeps today's", () => {
  const raw = "{\"server\":\"s\",\"name\":\"lookup\",\"arguments\":{\"path\":\"p\"}}";
  for (const [offered, label] of /** @type {[boolean, string][]} */ ([[true, "MCP · lookup on s"], [false, "mcp_call"]])) {
    const chat = { id: "c1", title: "Example", messages: [
      { role: "user", content: "Look", meta: { typed: "Look" } },
      { role: "assistant", content: "", ...(offered ? { meta: { mcp: { offered: 2 } } } : {}),
        tool_calls: [{ id: "m1", type: "function", function: { name: "mcp_call", arguments: raw } }] },
    ] };
    const panel = Object.assign(Object.create(SolderPanel.prototype), { chat, runs: new Map(), activeRun: null });
    const real = JSON.parse;
    let parsed = 0;
    JSON.parse = function (/** @type {any} */ text, /** @type {any} */ reviver) { if (text === raw) parsed++; return real.call(JSON, text, reviver); };
    let items;
    try { items = panel.items().items; } finally { JSON.parse = real; }
    const step = items.flatMap((/** @type {any} */ item) => item.kind === "fold" ? item.items : [item]).find((/** @type {any} */ item) => item.id === "m1");
    assert.equal(step.label, label, String(offered));
    assert.equal(step.path, "", "an argument named path isn't a file the step points at");
    assert.equal(step.pending, true);
    assert.equal(parsed, 0, String(offered));
  }
});

test("panel: deleting a chat withdraws its waiting MCP cards (stopped); a delete that didn't happen leaves them, and other chats keep theirs", async () => {
  const { fakeTransport } = require("./mcp-fake.js");
  for (const [removed, withdrawn] of /** @type {[any, boolean][]} */ ([[true, true], ["changed", false], [false, false]])) {
    const policy = { revision: 1, readAt: Date.now(), permits: () => true, async refresh() {} };
    const manager = createManager({ transports: new Map([["fake", fakeTransport()]]), profiles: { list: () => [{ id: "s", transport: "fake", generation: 1 }] }, policy });
    assert.equal(await manager.connect("s"), "connected");
    const decoded = decodeWrapper("mcp_call", JSON.stringify({ server: "s", name: "lookup", arguments: {} }), { nonText: false });
    const all = { run: () => true, stop: () => true, steer: () => true, task: () => true, model: () => true, gateway: () => true, context: () => true };
    const mine = manager.prepare({ chatId: "c1", callId: "x", decoded, conditions: all });
    const other = manager.prepare({ chatId: "c2", callId: "y", decoded, conditions: all });
    const panel = Object.assign(Object.create(SolderPanel.prototype), { mcp: manager, store: { remove: () => removed } });
    assert.equal(panel.removeChat("c1", "Example", {}), removed);
    /** @type {any} */
    let decision = "waiting";
    /** @type {any} */ (mine).decision.then((/** @type {any} */ d) => { decision = d; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(decision, withdrawn ? { choice: "withdrawn", reason: "stopped" } : "waiting", String(removed));
    assert.equal(manager.counts().tickets, withdrawn ? 1 : 2, "the other chat's card stays");
    assert.ok("ticketId" in other);
    manager.dispose();
  }
});

test("Connect: a server edited while its token box waits is cancelled, and nothing is sent to either address", async () => {
  const server = await startServer({ token: "typed-token" });
  const servers = (/** @type {string} */ name, /** @type {string} */ url) => [{ id: "aa123456", name, url, auth: "bearer" }];
  settings.set("solder.readOnly", false);
  settings.set("solder.mcpAllowLoopback", true);
  settings.set("solder.mcpServers", servers("Renamed", server.url));
  /** @type {(value: string) => void} */
  let answer = () => {};
  // The box closes only when the Connect is cancelled (or answered).
  const asked = new Promise((resolve) => { inputBox = (_options, token) => { resolve(undefined); return new Promise((done) => { answer = done; token.onCancellationRequested(() => done(undefined)); }); }; });
  const mcp = createMcp();
  /** @type {[string, string | undefined][]} */
  const notes = [];
  try {
    const connecting = mcp.action({ op: "mcpConnect", id: "aa123456" }, { mcpForm: null }, (/** @type {string} */ text, /** @type {any} */ kind) => notes.push([text, kind]));
    await asked;
    assert.equal(mcp.status().servers[0].state, "connecting", "reserved before the token is asked");
    await editor.workspace.getConfiguration("solder").update("mcpServers", servers("Different", server.url + "2"));
    await connecting;
    answer("typed-token");
    assert.equal(server.requests.length, 0, "no discovery, no list, no token, to the old or the new address");
    assert.equal(mcp.status().servers[0].state, "disconnected");
    assert.deepEqual(notes, [["Connect cancelled.", undefined]]);
  } finally {
    mcp.dispose();
    await server.close();
    for (const key of ["solder.readOnly", "solder.mcpAllowLoopback", "solder.mcpServers"]) settings.delete(key);
    inputBox = async () => undefined;
  }
});

test("Forget: a registration another server saved while the question waited stays; only the server forgotten goes", async () => {
  const a = { id: "aa123456", name: "Signed", url: "https://a.example.invalid/mcp", auth: "oauth", issuer: "https://id.example.invalid/" };
  const b = { id: "bb123456", name: "Other", url: "https://b.example.invalid/mcp", auth: "none" };
  settings.set("solder.mcpServers", [a, b]);
  /** @type {(pick: string) => void} */
  let confirm = () => {};
  warningAnswer = new Promise((resolve) => { confirm = resolve; });
  const mcp = createMcp();
  try {
    const forgetting = mcp.action({ op: "mcpForget", id: b.id }, { mcpForm: null }, () => {});
    await new Promise((resolve) => setImmediate(resolve));
    const saved = { ...a, registration: { port: 50123, clientId: "client-1", binding: "b".repeat(64) } };
    await editor.workspace.getConfiguration("solder").update("mcpServers", [saved, b]);
    confirm("Forget");
    await forgetting;
    assert.deepEqual(settings.get("solder.mcpServers"), [saved]);
  } finally {
    mcp.dispose();
    settings.delete("solder.mcpServers");
    warningAnswer = undefined;
  }
});
