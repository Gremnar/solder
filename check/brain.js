// @ts-check
"use strict";
// Real VS Code Extension Host check for Solder's Brain:
// verifies node:sqlite FTS5 + fts5vocab inside VS Code's Extension Host, Settings -> Memory tab,
// page CRUD + archive + Timeline restore, contextual recall chip on a scripted turn, and restart persistence.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const { SolderPanel } = require("../src/panel.js");
const { Engine } = require("../src/engine.js");
const { BrainWiki } = require("../src/brain-wiki.js");

exports.run = async function () {
  const dir = String(process.env.SOLDER_CHECK_DIR);
  const log = path.join(dir, "brain.log");
  const storage = path.join(dir, "gs-brain");
  const check = (/** @type {string} */ name, /** @type {any} */ ok) =>
    fs.appendFileSync(log, (ok ? "PASS " : "FAIL ") + name + "\n");
  /** @type {any[]} */
  const subscriptions = [];
  const posted = /** @type {any[]} */ ([]);
  const asks = /** @type {any[]} */ ([]);

  try {
    // 1. Verify node:sqlite FTS5 + fts5vocab inside VS Code's Extension Host runtime
    let ftsOk = false;
    let vocabOk = false;
    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(":memory:");
      db.exec("CREATE VIRTUAL TABLE hits USING fts5(id UNINDEXED, title, body, category, summary, tokenize='porter unicode61')");
      db.prepare("INSERT INTO hits VALUES (?, ?, ?, ?, ?)").run("1", "Build", "running tests", "Dev", "Summary");
      ftsOk = db.prepare("SELECT id FROM hits WHERE hits MATCH 'run' ORDER BY bm25(hits, 0, 3, 1, 2, 0.75)").all().length === 1;
      try {
        db.exec("CREATE VIRTUAL TABLE vocab USING fts5vocab(hits, row)");
        vocabOk = db.prepare("SELECT term, doc FROM vocab").all().length > 0;
      } catch { vocabOk = false; }
      db.close();
    } catch { ftsOk = false; }
    check("node:sqlite FTS5 works in VS Code Extension Host", ftsOk);
    fs.appendFileSync(log, `NOTE Extension Host node:sqlite fts5vocab=${vocabOk}\n`);

    const makePanel = () => {
      const panel = /** @type {any} */ (new SolderPanel(/** @type {any} */ ({
        subscriptions,
        globalStorageUri: vscode.Uri.file(storage),
        extensionUri: vscode.Uri.file(path.resolve(__dirname, "..")),
        secrets: { get: async () => undefined },
        globalState: { get() {}, async update() {} },
      })));
      const baseSettings = panel.settings.bind(panel);
      panel.settings = () => ({
        ...baseSettings(),
        endpoint: "http://127.0.0.1:1/v1/chat/completions",
        model: "model-a",
        assistModels: [],
        toolModels: "",
        readOnly: false,
        automaticMemory: true,
        brainRecall: true,
        brainAutoReview: false,
        brainEmbed: false,
      });
      panel.brainService.grantEndpointConsent("http://127.0.0.1:1/v1/chat/completions");
      const fakeClient = {
        endpoint: "http://127.0.0.1:1/v1/chat/completions",
        reply: async (/** @type {any} */ request) => {
          request.beforeSend?.();
          request.beforeAttempt?.();
          request.onDispatch?.();
          asks.push(request);
          return { content: "Acknowledged.", calls: [] };
        },
      };
      panel.client = () => fakeClient;
      panel.view = {
        visible: true,
        webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); return Promise.resolve(true); } },
      };
      return panel;
    };

    const panel = makePanel();

    // 2. Open Settings -> Memory tab and create, edit, archive, and restore a Brain page via brainUI IPC
    await panel.onMessage({ type: "memorySettings", chatId: panel.chat.id });
    check("Settings -> Memory tab opens cleanly", panel.settingsScreen.view?.tab === "memory");

    const uiCall = async (/** @type {string} */ action, extra = {}) => {
      const before = posted.length;
      await panel.onMessage({ type: "brainUI", reqId: before + 1, action, ...extra });
      return posted.slice(before).find((m) => m.type === "brainUI" && m.action === action);
    };

    const created = await uiCall("save", {
      title: "PLC Baud Rate",
      category: "Hardware",
      scope: "global",
      body: "Controller port COM4 uses 115200 baud with no parity.",
    });
    check("Settings -> Memory creates Brain page", created?.ok && created.page?.title === "PLC Baud Rate");

    const edited = await uiCall("save", {
      id: created.page.id,
      revision: created.page.revision,
      title: "PLC Baud Rate",
      category: "Hardware",
      body: "Controller port COM4 uses 115200 baud with even parity and RTS flow control.",
    });
    check("Settings -> Memory inline edit advances revision", edited?.ok && edited.page?.revision !== created.page.revision);

    const archived = await uiCall("archive", { id: created.page.id, revision: edited.page.revision });
    check("Settings -> Memory archives Brain page", archived?.ok);

    const timeline = await uiCall("timeline");
    const targetRev = timeline?.timeline?.find((/** @type {any} */ r) => r.revision === edited.page.revision);
    check("Timeline shows archived history", !!targetRev);

    const restored = await uiCall("restore", {
      id: created.page.id,
      revision: edited.page.revision,
      expected: targetRev.current_revision,
    });
    check("Timeline restores Brain page", restored?.ok && restored.page?.action === "Restored");
    panel.settingsScreen.close();

    // 3. Scripted turn triggers contextual recall (<brain_evidence> outbound only) + recall chip in UI
    panel.chat = { ...Engine.newChat(), titleSource: "user" };
    panel.useChat(panel.chat);
    const execute = panel.executeRun.bind(panel);
    let done = Promise.resolve();
    panel.executeRun = (/** @type {any[]} */ ...args) => (done = execute(...args));
    await panel.onMessage({ type: "send", text: "What baud rate does COM4 use?" });
    await done;

    const sentReq = asks.at(-1);
    const wireUser = sentReq?.messages?.find((/** @type {any} */ m) => m.role === "user");
    check("Contextual recall injects <brain_evidence> on wire message",
      typeof wireUser?.content === "string" && wireUser.content.includes("<brain_evidence>") && wireUser.content.includes("115200 baud"));
    check("<brain_evidence> is NOT persisted in chat JSON",
      !String(panel.chat.messages[0]?.content || "").includes("<brain_evidence>"));
    const uiItems = panel.items(true).items;
    check("Per-turn recall chip surfaced to webview",
      uiItems.some((/** @type {any} */ it) => it.kind === "user" && it.brainRecall?.pages?.some((/** @type {any} */ p) => p.title === "PLC Baud Rate")));

    // 4. Restart persistence: fresh panel instance reads the persisted Brain page from disk
    const panel2 = makePanel();
    const persisted = new BrainWiki(panel2.brainService.brainFolder).pages({ allScopes: true });
    check("Brain page persists across panel restart",
      persisted.some((p) => p.id === created.page.id && p.body.includes("RTS flow control")));

    // 5. Real VS Code registration & saving of all 4 new 0.13.0 Brain settings, including synthetic mapped-drive
    // and UNC share paths (zero real network I/O) plus read-only folder picker validation.
    const cfg = vscode.workspace.getConfiguration("solder");
    check("All four 0.13.0 Brain settings are registered in VS Code",
      cfg.inspect("brainFolder")?.defaultValue === ""
      && cfg.inspect("brainRecall")?.defaultValue === true
      && cfg.inspect("brainAutoReview")?.defaultValue === true
      && cfg.inspect("brainEmbed")?.defaultValue === false);

    const origValidate = panel2.settingsScreen.hooks.validateBrainFolder;
    const origDialog = vscode.window.showOpenDialog;
    try {
      await panel2.settingsScreen.open("memory");
      check("Settings -> Memory reports brainMissing=false on fresh 0.13.0 load", panel2.settingsScreen.view?.brainMissing === false);

      // Stub only the filesystem probe for synthetic non-existent network paths (still runs overlap validation & real VS Code config.update).
      const { validateBrainFolderOverlap } = require("../src/brain-service.js");
      panel2.settingsScreen.hooks.validateBrainFolder = (/** @type {string} */ folder) => {
        validateBrainFolderOverlap(folder, storage);
      };

      const syntheticMapped = "Q:\\SharedBrain";
      await panel2.settingsScreen.handle({ action: "set", field: "brainFolder", value: syntheticMapped });
      check("solder.brainFolder saves synthetic mapped-drive path cleanly",
        vscode.workspace.getConfiguration("solder").inspect("brainFolder")?.globalValue === syntheticMapped
        && panel2.settingsScreen.view?.noticeKind !== "bad");

      const syntheticUnc = "\\\\files.invalid\\share\\brain";
      vscode.window.showOpenDialog = async () => [vscode.Uri.file(syntheticUnc)];
      await panel2.settingsScreen.handle({ action: "pickBrainFolder" });
      check("solder.brainFolder saves synthetic UNC path via Choose folder cleanly",
        vscode.workspace.getConfiguration("solder").inspect("brainFolder")?.globalValue === syntheticUnc
        && panel2.settingsScreen.view?.noticeKind !== "bad");

      // Real read-only picker validation on an empty local temp folder does not fail or create wiki/ prematurely.
      const emptyLocal = path.join(dir, "empty-brain-ro");
      fs.mkdirSync(emptyLocal, { recursive: true });
      const expectedLocal = vscode.Uri.file(emptyLocal).fsPath;
      panel2.settingsScreen.hooks.validateBrainFolder = origValidate;
      vscode.window.showOpenDialog = async () => [vscode.Uri.file(emptyLocal)];
      await panel2.settingsScreen.handle({ action: "pickBrainFolder" });
      check("Choose folder accepts empty folder in read-only mode without creating wiki/ prematurely",
        vscode.workspace.getConfiguration("solder").inspect("brainFolder")?.globalValue === expectedLocal
        && !fs.existsSync(path.join(emptyLocal, "wiki")));

      await panel2.settingsScreen.handle({ action: "resetBrainFolder" });
      check("resetBrainFolder clears solder.brainFolder cleanly",
        vscode.workspace.getConfiguration("solder").inspect("brainFolder")?.globalValue === "");
      panel2.settingsScreen.close();
    } finally {
      panel2.settingsScreen.hooks.validateBrainFolder = origValidate;
      vscode.window.showOpenDialog = origDialog;
      await vscode.workspace.getConfiguration("solder").update("brainFolder", undefined, vscode.ConfigurationTarget.Global);
    }

    for (const sub of subscriptions) try { sub.dispose?.(); } catch { /* ignore */ }
  } catch (err) {
    fs.appendFileSync(log, `!!! ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  } finally {
    fs.appendFileSync(log, "=== end\n");
  }
};
