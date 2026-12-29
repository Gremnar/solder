// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js policy` (see check/README.md).
// Runs inside a real VS Code extension host: Solder activates with its policy read (real reg.exe), and a policy in
// force is what settings see, with locked settings left as they were.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
// The repo this file is in, and the throwaway folder check/run.js made for this run.
const REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "policy.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, detail);

exports.run = async function () {
  fs.writeFileSync(LOG, `=== policy ${new Date().toISOString()}\n`);
  try { await main(); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

async function embeddingControls(panel, policy, folder) {
  const { tools, settingsScreen: screen } = panel;
  const budget = tools.embedBudget(), calls = [];
  const click = action => panel.onMessage({ type: "settingsScreen", action });
  let refreshes = 0;
  panel.client = () => ({ embed: async request => { calls.push(request); return { vectors: [[1, 0]], tokens: 7 }; } });
  tools.refreshDocs = () => { refreshes++; };
  tools.embedFree = () => false;
  try {
    budget.spend(444);
    for (const folders of [[], [{ path: folder }]]) {
      tools.docsFolders = () => folders;
      const before = calls.length;
      await screen.open("docs");
      const { docsStatus, canTestEmbedding } = screen.view;
      check("keyword budget without indexing, folders " + folders.length, !docsStatus.meaning && canTestEmbedding &&
        docsStatus.embedUsage.today === 444 + before * 7 && calls.length === before);
      await click("raiseEmbedBudget");
      await click("testEmbedding");
      check("Raise and Test work without starting docs, folders " + folders.length, !refreshes && screen.view.docsStatus.embedUsage.raised &&
        calls.length === before + 1 && calls[before].input.length === 1 && calls[before].model === "embed-a" &&
        screen.view.docsStatus.embedUsage.today === 444 + calls.length * 7);
    }
    delete tools.embedFree;
    const local = [["embeddingmodel", "embed-a"], ["endpoint", "http://localhost/v1/chat/completions"]];
    policy.apply(new Map(local), "");
    check("loopback is normally unmetered", tools.docsState().embedUsage.free);
    policy.apply(new Map([...local, ["embeddailybudget", 444]]), "");
    await screen.open("docs");
    await click("raiseEmbedBudget");
    await click("testEmbedding");
    const usage = screen.view.docsStatus.embedUsage;
    check("locked loopback ignores earlier raises and refuses an over-budget test", !usage.free && !usage.raised &&
      usage.budget === 444 && calls.length === 2 && screen.view.noticeKind === "bad");
    policy.apply(new Map([...local, ["docssearch", "keyword"]]), "");
    await click("testEmbedding");
    check("locked keyword policy blocks stale Test actions", !(await screen.values()).canTestEmbedding && calls.length === 2);
  } finally {
    screen.close();
    delete panel.client;
    delete tools.embedFree;
    delete tools.docsFolders;
    delete tools.refreshDocs;
  }
}

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  const began = Date.now();
  await ext.activate();
  check("activates (with the policy read first)", ext.isActive, `${Date.now() - began} ms`);
  const { policy } = require(path.join(REPO, "src", "policy.js"));
  const { config, isConfigured } = require(path.join(REPO, "src", "config.js"));
  const { SolderPanel, parseReviewArg } = require(path.join(REPO, "src", "panel.js"));
  check("no policy on this PC, and no error", policy.error === "" && policy.names.length === 0, JSON.stringify({ error: policy.error, names: policy.names }));
  const user = vscode.workspace.getConfiguration("solder");
  await user.update("maxRounds", 40, vscode.ConfigurationTarget.Global);
  // A policy in force (as if read from the registry).
  policy.apply(new Map([["endpoint", "https://gw.example.com/v1/chat/completions"], ["maxrounds", 12], ["orgrules", "Comment in English."]]), "");
  check("enforced values are what Solder reads", config().get("endpoint", "") === "https://gw.example.com/v1/chat/completions" && config().get("maxRounds", 30) === 12);
  await config().update("maxRounds", 77, vscode.ConfigurationTarget.Global);
  check("a locked setting isn't written", vscode.workspace.getConfiguration("solder").get("maxRounds") === 40, String(vscode.workspace.getConfiguration("solder").get("maxRounds")));
  check("the user's own value is still there underneath", config().own("maxRounds", 30) === 40);
  await config().update("effort", "high", vscode.ConfigurationTarget.Global);
  check("an unlocked one is", vscode.workspace.getConfiguration("solder").get("effort") === "high");

  // PromptCaching policy + dynamic compactAt default (225k active vs 100k off, overridden by explicit CompactAtTokens / user value).
  const gs = path.join(T, "gs-policy");
  fs.rmSync(gs, { recursive: true, force: true });
  const panel = new SolderPanel({ secrets: { get: async () => "", store: async () => {}, delete: async () => {} }, subscriptions: [], extension: ext,
    globalStorageUri: vscode.Uri.file(gs), storageUri: undefined, extensionUri: ext.extensionUri }, { appendLine() {}, show() {} });
  const origRefresh = policy.refresh;
  policy.refresh = async () => false;
  try {
    const screen = panel.settingsScreen;
    for (const [value, expected] of [[1, "on"], [0, "off"], [2, "off"]]) {
      const own = expected !== "on";
      await user.update("automaticMemory", own, vscode.ConfigurationTarget.Global);
      policy.apply(new Map([["automaticmemory", value]]), "");
      await screen.open("rules");
      await screen.handle({ action: "set", field: "automaticMemory", value: expected === "on" ? "off" : "on" });
      check("AutomaticMemory " + value + " overrides and locks the master only", screen.view.locked.automaticMemory &&
        screen.view.automaticMemory === expected && panel.settings().automaticMemory === (expected === "on") &&
        config().inspect("automaticMemory")?.globalValue === own && !screen.view.locked.rules);
    }
    screen.close();
    await user.update("automaticMemory", undefined, vscode.ConfigurationTarget.Global);
    policy.apply(new Map([["embeddingmodel", "embed-a"], ["docssearch", "keyword"]]), "");
    check("enforced keyword search blocks memory embeddings", !panel.brainService.allowedEmbeddingModel());
    policy.apply(new Map([["embeddingmodel", "embed-a"], ["modelfilter", "^model-"]]), "");
    check("model filter also applies to memory embeddings", !panel.brainService.allowedEmbeddingModel());
    policy.apply(new Map([["embeddingmodel", "embed-a"]]), "");
    check("memory can use an allowed model while docs remain on keywords", panel.brainService.allowedEmbeddingModel()?.model === "embed-a");
    await embeddingControls(panel, policy, gs);
    await user.update("promptCaching", undefined, vscode.ConfigurationTarget.Global);
    await user.update("compactAtTokens", undefined, vscode.ConfigurationTarget.Global);
    await user.update("maxRounds", undefined, vscode.ConfigurationTarget.Global);
    policy.apply(new Map([["promptcaching", "on"]]), "");
    const onSettings = panel.settings();
    check("PromptCaching=on locks promptCaching and defaults compactAt to 225,000 and maxRounds to 0 (unlimited) when unset",
      policy.locked("promptCaching") && onSettings.promptCaching === "on" && onSettings.cacheDiscount === "on"
        && onSettings.compactAt === 225_000 && !isConfigured("compactAtTokens")
        && onSettings.maxRounds === 0 && !isConfigured("maxRounds"),
      JSON.stringify({ locked: policy.locked("promptCaching"), promptCaching: onSettings.promptCaching, cacheDiscount: onSettings.cacheDiscount, compactAt: onSettings.compactAt, maxRounds: onSettings.maxRounds }));
    await panel.settingsScreen.open();
    await panel.settingsScreen.handle({ action: "set", field: "promptCaching", value: "off" });
    check("locked PromptCaching refuses Settings changes", config().get("promptCaching", "auto") === "on");

    policy.apply(new Map([["promptcaching", "on"], ["compactattokens", 175_000], ["maxrounds", 18]]), "");
    const forcedCompact = panel.settings();
    check("explicit CompactAtTokens and MaxRounds policies override automatic cached defaults",
      isConfigured("compactAtTokens") && forcedCompact.compactAt === 175_000 && isConfigured("maxRounds") && forcedCompact.maxRounds === 18,
      JSON.stringify({ compactAt: forcedCompact.compactAt, maxRounds: forcedCompact.maxRounds }));

    panel.cacheDiscount.state = { value: "on", asOf: "2026-12-04T00:00:00.000Z", how: "test" };
    policy.apply(new Map([["promptcaching", "off"]]), "");
    const offSettings = panel.settings();
    check("PromptCaching=off overrides live detected cache discount and defaults compactAt to 100,000 and maxRounds to 0 (unlimited)",
      offSettings.cacheDiscount === "off" && offSettings.compactAt === 100_000 && offSettings.maxRounds === 0,
      JSON.stringify({ cacheDiscount: offSettings.cacheDiscount, compactAt: offSettings.compactAt, maxRounds: offSettings.maxRounds }));

    policy.apply(new Map(), "");
    await panel.settingsScreen.open();
    await panel.settingsScreen.handle({ action: "set", field: "promptCaching", value: "on" });
    await panel.settingsScreen.handle({ action: "set", field: "compactAt", value: "160000" });
    const custom = panel.settings();
    const valsBefore = await panel.settingsScreen.values();
    check("user custom compactAt overrides 225k and Settings exposes Reset to auto",
      custom.compactAt === 160_000 && valsBefore.compactAtCustom === true && valsBefore.compactAtDefault === 225_000 && valsBefore.cacheActive === true,
      JSON.stringify({ compactAt: custom.compactAt, custom: valsBefore.compactAtCustom, def: valsBefore.compactAtDefault, active: valsBefore.cacheActive }));
    await panel.settingsScreen.handle({ action: "resetCompactAt" });
    const resetSettings = panel.settings();
    const valsAfter = await panel.settingsScreen.values();
    check("resetCompactAt clears custom override back to automatic 225,000",
      !isConfigured("compactAtTokens") && resetSettings.compactAt === 225_000 && valsAfter.compactAtCustom === false,
      JSON.stringify({ compactAt: resetSettings.compactAt, custom: valsAfter.compactAtCustom }));

    // maxRounds custom override + resetMaxRounds back to unlimited (0)
    await panel.settingsScreen.handle({ action: "set", field: "maxRounds", value: "25" });
    const customRounds = panel.settings();
    const roundsVals = await panel.settingsScreen.values();
    check("user custom maxRounds overrides unlimited default and Settings exposes Reset",
      customRounds.maxRounds === 25 && roundsVals.maxRoundsCustom === true && roundsVals.maxRoundsDefault === 0,
      JSON.stringify({ maxRounds: customRounds.maxRounds, custom: roundsVals.maxRoundsCustom, def: roundsVals.maxRoundsDefault }));
    await panel.settingsScreen.handle({ action: "resetMaxRounds" });
    const resetRounds = panel.settings();
    const resetRoundsVals = await panel.settingsScreen.values();
    check("resetMaxRounds clears custom override back to unlimited (0)",
      !isConfigured("maxRounds") && resetRounds.maxRounds === 0 && resetRoundsVals.maxRoundsCustom === false,
      JSON.stringify({ maxRounds: resetRounds.maxRounds, custom: resetRoundsVals.maxRoundsCustom }));

    // Phase 2 parseReviewArg helper
    check("parseReviewArg handles empty, base, fork, and fork + base cleanly",
      JSON.stringify([parseReviewArg(""), parseReviewArg("main"), parseReviewArg("fork"), parseReviewArg("fork origin/main")]) ===
      JSON.stringify([{ fork: false, base: "" }, { fork: false, base: "main" }, { fork: true, base: "" }, { fork: true, base: "origin/main" }]));

    // Terminal Bridge Phase 2: diagnostics reports shell integration status, and captureTerminalEnd extracts middle errors + errorSummary
    const fakeTerm = { name: "mock" };
    const midErrLines = Array.from({ length: 350 }, (_, i) => `step ${i + 1}`);
    midErrLines[140] = "TypeError: cannot read properties of undefined (reading 'id')";
    const fakeExec = {
      commandLine: { value: "node --test" },
      read: async function* () { yield midErrLines.join("\n"); },
    };
    panel.captureTerminalStart({ terminal: fakeTerm, execution: fakeExec });
    await panel.captureTerminalEnd({ terminal: fakeTerm, execution: fakeExec, exitCode: 1 });
    check("Terminal Bridge Phase 2 captures middle errorSummary and auto-attaches failed chip",
      panel.lastTerminal?.exitCode === 1
        && /TypeError:/.test(panel.lastTerminal?.errorSummary || "")
        && panel.attachments.some((a) => a.kind === "terminal" && a.failed && /TypeError:/.test(a.text)),
      JSON.stringify({ summary: panel.lastTerminal?.errorSummary, attached: panel.attachments.length }));
    check("diagnostics includes Terminal shell integration status and last capture",
      /Terminal: \d+ open \(\d+ with shell integration\) · last capture: exit 1, \d+ lines/.test(panel.diagnostics()));

    // Phase 1 cache helpers: wider inline budget, chat-ID-free systemPrompt, and once-per-epoch scratch note (re-announced on fork).
    const { Engine } = require(path.join(REPO, "src", "engine.js"));
    const { systemPrompt } = require(path.join(REPO, "src", "prompt.js"));
    check("inlineLimit widens to 80,000 when prompt caching is active", panel.inlineLimit() === 80_000, String(panel.inlineLimit()));
    const chatA = Engine.newChat();
    const chatB = Engine.newChat();
    const sysA = systemPrompt(panel.promptContext(chatA));
    const sysB = systemPrompt(panel.promptContext(chatB));
    check("systemPrompt is identical across distinct chats (no per-chat scratch ID)", sysA === sysB && !sysA.includes(chatA.id));
    check("scratchNoteFor omits scratch path in read-only mode", panel.scratchNoteFor(chatA) === "");
    await user.update("readOnly", false, vscode.ConfigurationTarget.Global);
    const scratchA = panel.scratchNoteFor(chatA);
    check("scratchNoteFor returns chat A's scratch path on first turn when writable", !!scratchA && scratchA.endsWith(chatA.id), scratchA);
    chatA.messages.push({ role: "user", content: "hi", meta: { scratch: scratchA } });
    check("scratchNoteFor skips re-announcing in same epoch", panel.scratchNoteFor(chatA) === "");
    const forkedA = Engine.fork(chatA);
    const scratchFork = panel.scratchNoteFor(forkedA);
    check("scratchNoteFor announces forked chat's own scratch path on first new turn", !!scratchFork && scratchFork.endsWith(forkedA.id) && scratchFork !== scratchA, scratchFork);

    // Long-chat perf: items() sends hasOutput (no inline 6k output blobs), post() omits unchanged items, and sendStepOutput delivers on demand.
    const postedStates = [];
    const oldView = panel.view;
    panel.view = { visible: true, webview: { postMessage: (m) => postedStates.push(m) } };
    panel._postedItems = null;
    const perfChat = Engine.newChat();
    perfChat.messages.push(
      { role: "user", content: "read big file", meta: { typed: "read big file" } },
      { role: "assistant", content: "", tool_calls: [{ id: "big1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "big.txt" }) } }] },
      { role: "tool", tool_call_id: "big1", content: "Z".repeat(9000), meta: { name: "read_file", summary: "Read big.txt" } },
      { role: "assistant", content: "Done." },
    );
    panel.chat = perfChat;
    panel.post();
    panel.post(); // second post with no transcript change should omit `items`
    const firstPost = postedStates[0];
    const secondPost = postedStates[1];
    const foldStep = firstPost?.chat?.items?.find((i) => i.kind === "fold")?.items?.[0];
    check("items() sends lazy hasOutput boolean without inline 6k output blob",
      foldStep?.hasOutput === true && foldStep?.output === undefined, foldStep);
    check("post() omits unchanged chat.items on subsequent composer/effort updates",
      Array.isArray(firstPost?.chat?.items) && secondPost?.chat?.items === undefined && firstPost?.chat?.itemsKey === secondPost?.chat?.itemsKey,
      { firstHas: Array.isArray(firstPost?.chat?.items), secondHas: Array.isArray(secondPost?.chat?.items) });
    panel.sendStepOutput("big1");
    const stepMsg = postedStates.find((m) => m.type === "stepOutput" && m.id === "big1");
    check("sendStepOutput delivers truncated 6k output on demand",
      !!stepMsg && stepMsg.chatId === perfChat.id && stepMsg.output.length === 6002 && stepMsg.output.endsWith("\n…"),
      { len: stepMsg?.output?.length });

    // Scratch path links (`scratch/file.js`, `scratch/<id>/file.js`, bare `file.js`) resolve to the chat's scratch folder without allowing traversal, and Save copy to… copies live buffer/file.
    const scratchDir = panel.tools.scratchPath(perfChat.id);
    fs.mkdirSync(scratchDir, { recursive: true });
    const scratchFile = path.join(scratchDir, "probe.js");
    fs.writeFileSync(scratchFile, "console.log('from scratch');\n");
    const resolvedShort = panel.shownChatPath("scratch/probe.js");
    const resolvedWithId = panel.shownChatPath(`scratch/${perfChat.id}/probe.js`);
    const resolvedBare = panel.shownChatPath("probe.js");
    const resolvedEscape = panel.shownChatPath("scratch/../escape.txt");
    check("shownChatPath resolves scratch/file, scratch/<id>/file, and bare scratch filename while blocking traversal",
      path.resolve(resolvedShort.full).toLowerCase() === path.resolve(scratchFile).toLowerCase()
        && path.resolve(resolvedWithId.full).toLowerCase() === path.resolve(scratchFile).toLowerCase()
        && path.resolve(resolvedBare.full).toLowerCase() === path.resolve(scratchFile).toLowerCase()
        && !resolvedEscape.scratch,
      { short: resolvedShort.full, withId: resolvedWithId.full, bare: resolvedBare.full, esc: resolvedEscape });

    const savedDest = path.join(gs, "saved-probe.js");
    const own = require("node:module").createRequire(path.join(REPO, "src", "panel.js"))("vscode");
    const origSaveDlg = own.window.showSaveDialog;
    own.window.showSaveDialog = async () => vscode.Uri.file(savedDest);
    try {
      await panel.pathAction("saveAs", "scratch/probe.js", "scratch/probe.js");
      check("pathAction saveAs copies a scratch file to the chosen destination",
        fs.existsSync(savedDest) && fs.readFileSync(savedDest, "utf8").includes("from scratch"),
        savedDest);
    } finally {
      own.window.showSaveDialog = origSaveDlg;
    }

    panel.view = oldView;
    panel.settingsScreen.close();
  } finally {
    policy.refresh = origRefresh;
    await user.update("promptCaching", undefined, vscode.ConfigurationTarget.Global);
    await user.update("compactAtTokens", undefined, vscode.ConfigurationTarget.Global);
    await user.update("readOnly", undefined, vscode.ConfigurationTarget.Global);
    await user.update("maxRounds", undefined, vscode.ConfigurationTarget.Global);
    await user.update("effort", undefined, vscode.ConfigurationTarget.Global);
    policy.apply(new Map(), "");
    panel.tools.dispose();
    fs.rmSync(gs, { recursive: true, force: true });
  }
}
