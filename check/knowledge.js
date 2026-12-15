// @ts-check
"use strict";
// Real editor and panel. Stand in for native dialogs and intercept asks before any model access.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const { SolderPanel } = require("../src/panel.js");
const { Engine } = require("../src/engine.js");

exports.run = async function () {
  const dir = String(process.env.SOLDER_CHECK_DIR);
  const log = path.join(dir, "knowledge.log");
  const check = (/** @type {string} */ name, /** @type {any} */ ok) => fs.appendFileSync(log, (ok ? "PASS " : "FAIL ") + name + "\n");
  /** @type {any[]} */
  const subscriptions = [], posted = [], asks = [], answers = [];
  try {
    const panel = /** @type {any} */ (new SolderPanel(/** @type {any} */ ({
      subscriptions, globalStorageUri: vscode.Uri.file(path.join(dir, "gs-knowledge")),
      extensionUri: vscode.Uri.file(path.resolve(__dirname, "..")),
      secrets: { get: async () => undefined }, globalState: { get() {}, async update() {} },
    })));
    panel.client = () => { throw new Error("Unexpected client access"); };
    const index = panel.tools.docsIndex();
    index.count();
    subscriptions.push({ dispose() {
      panel.tools.dispose();
      check("SQLite closed on shutdown without reopening", !index.db && panel.tools.docsIndex() === null);
    } });
    panel.view = { visible: true, webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); return Promise.resolve(true); } } };
    panel.beginRun = () => ({ id: panel.chat.id, engine: { ask: async (/** @type {any} */ _chat, /** @type {string} */ text, /** @type {any} */ extra) => asks.push({ text, extra }) } });
    const state = () => { panel.post(); return posted.filter((m) => m.type === "state").at(-1); };
    const file = vscode.Uri.file(path.join(dir, "ws", "notes.md"));
    const editor = await vscode.window.showTextDocument(file);
    editor.selection = new vscode.Selection(1, 0, 1, 0);
    panel.knowledge.api = { env: vscode.env, workspace: vscode.workspace, Uri: vscode.Uri, Range: vscode.Range,
      window: {
        get activeTextEditor() { return vscode.window.activeTextEditor; },
        showInputBox: async () => answers.shift(),
        showQuickPick: async (/** @type {any[]} */ rows) => rows[answers.shift()],
        showWarningMessage: async () => answers.shift(),
        showInformationMessage() {},
        showTextDocument: vscode.window.showTextDocument,
      } };
    const open = async (/** @type {any[]} */ ...steps) => {
      answers.push(...steps);
      await panel.onMessage({ type: "knowledge", chatId: panel.chat.id });
    };
    const note = "Keep checkpoints in order";
    await open(0, note, 1, "Save");
    const [scope] = panel.knowledge.choices();
    const [saved] = panel.knowledge.store.list(scope);
    check("saved only the relative source and line with a fingerprint", saved.source.file === "notes.md" && saved.source.line === 2);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    await open(2, 2);
    check("source opens on the original line without selecting its text", vscode.window.activeTextEditor?.selection.active.line === 1 && editor.selection.isEmpty);
    await open(2, 1, "Attach");
    const [chip] = state().attachments;
    check("chip is removable and private before Send", chip.knowledge && !JSON.stringify(posted).includes(note) && !asks.length);
    const original = panel.chat;
    panel.chat = Engine.newChat();
    check("no pending note in another chat", !state().attachments.length);
    await panel.send({ text: "Ordinary message" });
    check("no automatic recall", !asks[0].extra.context.includes(note));
    panel.chat = original;
    await panel.onMessage({ type: "removeAttachment", id: chip.id });
    check("chip remove is reversible without forgetting", !state().attachments.length && panel.knowledge.store.list(scope).length === 1);
    await open(2, 1, "Attach");
    const handle = state().attachments[0].id;
    await panel.send({ text: "Command action" });
    check("command leaves a pending note alone", !asks[1].extra.context.includes(note) && state().attachments[0].id === handle);
    await panel.onMessage({ type: "send", chatId: original.id, knowledge: handle, text: "Question" });
    const { context, attachments } = asks[2].extra;
    check("only the approved text goes with Send", context.includes(note) && !context.includes("notes.md") && !context.includes("plain Markdown") && !attachments.length);
    check("no sticky attachment or path grant", !state().attachments.length && !panel.tools.attached.size);
    await open(2, 4, "Forget");
    check("forget removes the saved note", !panel.knowledge.store.list(scope).length);
  } catch (error) { fs.appendFileSync(log, "!!! " + String(error instanceof Error ? error.stack : error) + "\n"); }
  finally {
    for (const subscription of subscriptions) {
      try { subscription.dispose(); } catch (error) { fs.appendFileSync(log, "!!! teardown " + String(error) + "\n"); }
    }
    fs.appendFileSync(log, "=== end\n");
  }
};
