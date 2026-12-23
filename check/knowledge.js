// @ts-check
"use strict";
// Real editor and panel. Stand in for native dialogs and intercept asks before any model access.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const { SolderPanel } = require("../src/panel.js");
const { commitLine } = require("../test/memory-input.js");
const { Engine } = require("../src/engine.js");
const { Knowledge, scopes } = require("../src/knowledge.js");
const { createProject } = require("../src/projects.js");
const { ChatStore } = require("../src/store.js");
const { unzip } = require("../src/docs.js");

exports.run = async function () {
  const dir = String(process.env.SOLDER_CHECK_DIR);
  const peer = process.env.SOLDER_CHECK_PEER === "1";
  const log = path.join(dir, peer ? "peer.log" : "knowledge.log");
  const bundle = path.join(dir, "bundle");
  const storage = path.join(bundle, ".solder", "gs-knowledge");
  // Rendezvous outside the workspace. Separate VS Code profiles, sharing only
  // the synthetic Solder store. Wait for committed operations, never a fixed delay.
  const signal = (/** @type {string} */ name, value = "") => {
    const file = path.join(dir, name);
    fs.writeFileSync(file + ".tmp", String(value));
    fs.renameSync(file + ".tmp", file);
  };
  const wait = async (/** @type {string} */ name) => {
    const file = path.join(dir, name);
    const until = Date.now() + 60_000;
    while (!fs.existsSync(file)) {
      if (Date.now() > until || fs.existsSync(path.join(dir, "failed"))) throw new Error("Could not synchronize " + name);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return fs.readFileSync(file, "utf8");
  };
  const check = (/** @type {string} */ name, /** @type {any} */ ok) => fs.appendFileSync(log, (ok ? "PASS " : "FAIL ") + name + "\n");
  /** @type {any[]} */
  const subscriptions = [], posted = [], asks = [], answers = [];
  try {
    if (peer) {
      check("different extension host", Number(await wait("forget")) !== process.pid);
      const [scope] = scopes({ roots: (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath),
        trusted: vscode.workspace.isTrusted, remote: !!vscode.env.remoteName, chat: { folder: "." }, storage });
      const store = new Knowledge(storage);
      const [note] = store.list(scope);
      store.forget(scope, note);
      check("second window forgot the workspace decision", !store.list(scope).length);
      signal("forgotten");
      const id = await wait("delete");
      check("second window deleted the chat", new ChatStore(storage).remove(id));
      signal("deleted");
      return;
    }
    const panel = /** @type {any} */ (new SolderPanel(/** @type {any} */ ({
      subscriptions, globalStorageUri: vscode.Uri.file(storage),
      extensionUri: vscode.Uri.file(path.resolve(__dirname, "..")),
      secrets: { get: async () => undefined }, globalState: { get() {}, async update() {} },
    })));
    const settings = panel.settings.bind(panel);
    panel.settings = () => ({ ...settings(), model: "model-a", assistModels: [], toolModels: "" });
    panel.knowledgeRecipient = () => JSON.stringify({ model: "model-a", endpoint: "http://localhost/", assist: false });
    const script = /** @type {any[]} */ ([]);
    const client1 = { endpoint: "http://localhost/", reply: async (/** @type {any} */ request) => {
      request.beforeSend?.();
      request.beforeAttempt?.();
      request.onDispatch?.();
      asks.push(request.messages);
      const reply = script.shift() || { content: "Done.", calls: [] };
      if (reply.choice) reply.content = "Checked." + commitLine(request.messages, reply.choice);
      return reply;
    } };
    panel.client = () => client1;
    const execute = panel.executeRun.bind(panel);
    let completed = Promise.resolve();
    panel.executeRun = (/** @type {any[]} */ ...args) => completed = execute(...args);
    const send = async (/** @type {any} */ message) => {
      await panel.onMessage({ type: "send", ...message });
      await completed;
      await new Promise((resolve) => setImmediate(resolve));
    };
    const index = panel.tools.docsIndex();
    index.count();
    subscriptions.push({ dispose() {
      panel.tools.dispose();
      check("SQLite closed on shutdown without reopening", !index.db && panel.tools.docsIndex() === null);
    } });
    panel.view = { visible: true, webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); return Promise.resolve(true); } } };
    const [first, second] = panel.knowledge.choices();
    check("real multi-root window has separate scopes", first.key !== second.key && vscode.workspace.workspaceFolders?.length === 2);
    panel.chat.folder = ".";
    panel.chat.titleSource = "user";
    const state = () => { panel.post(); return posted.filter((m) => m.type === "state").at(-1); };
    const file = vscode.Uri.file(path.join(dir, "ws", "notes.md"));
    const editor = await vscode.window.showTextDocument(file);
    editor.selection = new vscode.Selection(1, 0, 1, 0);
    let modal = "";
    panel.knowledge.api = { env: vscode.env, workspace: vscode.workspace, Uri: vscode.Uri, Range: vscode.Range,
      window: {
        get activeTextEditor() { return vscode.window.activeTextEditor; },
        showInputBox: async () => answers.shift(),
        showQuickPick: async (/** @type {any[]} */ rows) => rows[answers.shift()],
        showWarningMessage: async (/** @type {string} */ msg, /** @type {any} */ options) => {
          if (options?.modal) { modal = options.detail; return answers.shift(); }
          throw new Error(msg);
        },
        showInformationMessage(/** @type {string} */ _message, /** @type {any} */ options) { if (options?.modal) { modal = options.detail; return answers.shift(); } },
        showTextDocument: vscode.window.showTextDocument,
      } };
    const open = async (/** @type {any[]} */ ...steps) => {
      answers.push(...steps);
      await panel.onMessage({ type: "knowledge", chatId: panel.chat.id });
      if (answers.length) throw new Error("Unused scripted picker answers");
    };
    const note = "Keep checkpoints in order";
    await open(0, note, 1, "Save");
    const [scope] = panel.knowledge.choices();
    const [saved] = panel.knowledge.store.list(scope);
    check("workspace note stays out of the second root", !panel.knowledge.store.list(second).length);
    check("saved only the relative source and line with a fingerprint", saved.source.file === "notes.md" && saved.source.line === 2);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    await open(4, 2);
    check("source opens on the original line without selecting its text", vscode.window.activeTextEditor?.selection.active.line === 1 && editor.selection.isEmpty);
    await open(4, 1, "Attach");
    const [chip] = state().attachments;
    check("chip is removable and private before Send", chip.knowledge && !JSON.stringify(posted).includes(note) && !asks.length);
    const original = panel.chat;
    panel.chat = Engine.newChat();
    panel.chat.titleSource = "user";
    check("no pending note in another chat", !state().attachments.length);
    await send({ text: "Ordinary message" });
    check("no automatic recall", asks.length === 1 && !JSON.stringify(asks[0]).includes(note));
    panel.chat = original;
    await panel.onMessage({ type: "removeAttachment", id: chip.id });
    check("chip remove is reversible without forgetting", !state().attachments.length && panel.knowledge.store.list(scope).length === 1);
    await open(4, 1, "Attach");
    const handle = state().attachments[0].id;
    await panel.send({ text: "Command action" });
    await completed;
    check("command leaves a pending note alone", asks.length === 2 && !JSON.stringify(asks[1]).includes(note) && state().attachments[0].id === handle);
    const busy = panel.beginRun(original);
    const steer = { type: "send", chatId: original.id, text: "Adjust", noteSteer: state().noteRun };
    await panel.onMessage(steer);
    check("busy steering leaves the pending note out of the queue", steer.noteSteer && busy.engine.steers.length === 1 &&
      !JSON.stringify(busy.engine.steers).includes(note) && state().attachments[0].id === handle);
    panel.runs.delete(original.id, busy);
    await panel.onMessage(steer);
    check("late steering restores the draft without a request", asks.length === 2 && posted.at(-1).type === "restore");
    await send({ chatId: original.id, knowledge: handle, text: "Question" });
    const context = asks[2].at(-1).content;
    check("only the approved text goes with Send", context.includes(note) && !context.includes("notes.md") && !context.includes("plain Markdown"));
    check("no sticky attachment or path grant", !state().attachments.length && !panel.tools.attached.size);
    await open(4, 1, "Attach");
    const changed = state().attachments[0].id;
    const bytes = fs.readFileSync(file.fsPath);
    fs.appendFileSync(file.fsPath, "changed");
    await send({ chatId: original.id, knowledge: changed, text: "Stale" });
    check("source changed after attachment cancels and clears the chip", asks.length === 3 && !state().attachments.length);
    fs.writeFileSync(file.fsPath, bytes);
    await open(4, 1, "Attach");
    const forgotten = state().attachments[0].id;
    signal("forget", String(process.pid));
    await wait("forgotten");
    await send({ chatId: original.id, knowledge: forgotten, text: "Revoked" });
    check("another window's forget cancels before a request", asks.length === 3 && !state().attachments.length);
    await send({ text: "Intentional retry" });
    check("an intentional Send succeeds after invalidation", asks.length === 4);
    createProject(bundle);
    panel.projects.add(bundle);
    const pending = "Private unsent decision";
    panel.knowledge.store.save(scope, { kind: "Decision", text: pending, source: null });
    const history = panel.store.text(original.id);
    check("sent note remains in local history after Forget", history.includes(note));
    fs.writeFileSync(path.join(bundle, "code.txt"), "public content");
    fs.writeFileSync(path.join(bundle, ".solder", "knowledge.sqlite"), "project file");
    for (const mode of /** @type {const} */ (["own", "all"])) {
      const target = path.join(dir, mode + ".zip");
      const result = await panel.exportProject(bundle, mode, target);
      const files = unzip(fs.readFileSync(target), () => true);
      check(mode + " ZIP includes project files and no profile data", result && files.size === (mode === "own" ? 2 : 3) &&
        files.has("bundle/.solder/project.json") && files.has("bundle/code.txt") === (mode === "all") &&
        files.get("bundle/.solder/knowledge.sqlite")?.toString() === "project file" &&
        [...files].every(([name, data]) => !name.includes("gs-knowledge") && !data.includes(note) && !data.includes(pending)));
    }
    check("ZIP exports preserve local chat history and do not send", history === panel.store.text(original.id) && asks.length === 4);
    const root = path.join(dir, "ws");
    createProject(root);
    panel.projects.add(root);
    panel.chat.project = root;
    await open(1, "Project finding", 0, "Save");
    const [owned] = panel.knowledge.choices();
    check("listed project is distinct from workspace notes", owned.key !== first.key && panel.knowledge.store.list(owned).length === 1);
    await open(4, 1, "Attach");
    const deleted = state().attachments[0].id;
    signal("delete", original.id);
    await wait("deleted");
    await send({ chatId: original.id, knowledge: deleted, text: "Recover me" });
    check("delete recovers the draft to a new chat without sending", panel.chat.id !== original.id &&
      panel.noteReceipts.get(deleted).target === panel.chat.id && asks.length === 4);

    const fresh = (folder = ".") => {
      panel.chat = { ...Engine.newChat(), folder, titleSource: "user" };
      panel.useChat(panel.chat);
    };
    panel.settings = () => ({ ...settings(), model: "model-a", assistModels: [], toolModels: "", readOnly: false });
    fresh();
    check("automatic memory starts off", !panel.settings().automaticMemory);
    const master = async (/** @type {string} */ value) => {
      await panel.settingsScreen.open("memory");
      await panel.settingsScreen.handle({ action: "set", field: "automaticMemory", value });
      check("Settings stores the master at user scope · " + value,
        vscode.workspace.getConfiguration("solder").inspect("automaticMemory")?.globalValue === (value === "on") &&
        panel.settingsScreen.view.automaticMemory === value && panel.settings().automaticMemory === (value === "on"));
      panel.settingsScreen.close();
    };
    await master("on");
    await open(2, 0, "Enable");
    script.push({ content: "", calls: [{ id: "read", name: "read_file", arguments: JSON.stringify({ path: "notes.md" }) }] },
      { choice: "Finding|checkpoint-format|Checkpoint records use plain Markdown.|notes.md", calls: [] });
    await send({ text: "Read notes.md to check checkpoint format." });
    const memory = panel.knowledge.memory.read(scope);
    check("automatic finding links the file read by the parent", memory.facts[0]?.source?.file === "notes.md");
    fresh();
    const ask = "Which checkpoint format applies?";
    await send({ text: ask });
    check("fresh chat recalls without attachment or private text", JSON.stringify(asks.at(-1)).includes("Checkpoint records") &&
      !JSON.stringify(asks.at(-1)).includes(pending) && !state().attachments.length);
    await master("off");
    check("turning off hides the old memory chip", panel.items().items.every((/** @type {any} */ item) => !item.recall));
    fresh();
    await send({ text: ask });
    check("the old grant stays dormant with the master off", !JSON.stringify(asks.at(-1)).includes("Checkpoint records") &&
      !panel.chat.messages[0].meta.recall && panel.knowledge.memory.read(scope).facts[0].rev === memory.facts[0].rev);
    await master("on");
    await send({ text: ask });
    check("turning on restores an approved level", JSON.stringify(asks.at(-1)).includes("Checkpoint records"));
    await editor.edit(edit => edit.insert(new vscode.Position(0, 0), "unsaved"));
    fresh();
    await send({ text: ask });
    check("unsaved editor hides the linked finding", !JSON.stringify(asks.at(-1)).includes("Checkpoint records"));
    await editor.document.save();
    fresh();
    await send({ text: ask });
    check("changed saved file stays out of recall", !JSON.stringify(asks.at(-1)).includes("Checkpoint records"));
    const verify = async (/** @type {string} */ line, text = "Recheck checkpoint format in notes.md.") => {
      fresh();
      script.push({ content: "", calls: [{ id: "verify", name: "read_file", arguments: JSON.stringify({ path: "notes.md" }) }] },
        { choice: line, calls: [] });
      await send({ text });
    };
    await verify("Remove|checkpoint-format|Checkpoint format retired.");
    check("stale finding only goes to a reader and invented evidence cannot retire it",
      !JSON.stringify(asks.at(-2)).includes("Checkpoint records") && JSON.stringify(asks.at(-1)).includes("Outdated finding") &&
      panel.knowledge.memory.read(scope).facts[0]?.rev === memory.facts[0].rev);
    await verify("Finding|rechecked-format|Checkpoint records use plain Markdown.|notes.md");
    const refreshed = panel.knowledge.memory.read(scope).facts;
    check("verified same-text refresh keeps identity and advances revision", refreshed.length === 1 &&
      refreshed[0].id === memory.facts[0].id && refreshed[0].rev !== memory.facts[0].rev);
    await editor.edit(edit => edit.insert(new vscode.Position(0, 0), 'The old doc says "Checkpoint format retired."\n'));
    await editor.document.save();
    await verify("Remove|checkpoint-format|Checkpoint format retired.");
    check("a literal fragment cannot hide its attribution", panel.knowledge.memory.read(scope).facts[0]?.rev === refreshed[0].rev);
    await editor.edit(edit => edit.insert(new vscode.Position(0, 0), "Checkpoint format retired.\n"));
    await editor.document.save();
    await verify("Remove|checkpoint-format|Checkpoint format retired.");
    check("literal current evidence retires one obsolete finding", !panel.knowledge.memory.read(scope).facts.length);
    await verify("Finding|checkpoint-format|Checkpoint formats are retired.|notes.md");
    await editor.edit(edit => edit.insert(new vscode.Position(0, 0), "New Markdown checkpoint documents.\n"));
    await editor.document.save();
    await open(2, 4, "Correct", "Checkpoint documents are Markdown.", "Refresh link");
    fresh();
    await send({ text: ask });
    check("reviewed correction with refreshed link is recalled", JSON.stringify(asks.at(-1)).includes("Checkpoint documents"));
    await open(2, 4, "Forget");
    check("Forget removes only automatic memory", !panel.knowledge.memory.read(scope).facts.length &&
      panel.knowledge.store.list(scope)[0]?.text === pending);

    await verify("Finding|checkpoint-format|Checkpoint documents are Markdown.|notes.md");
    const doc = editor.document;
    await editor.edit(edit => edit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), "Other notes.\n"));
    await doc.save();
    await verify("Remove|checkpoint-format");
    check("a vanished finding needs evidence beyond the changed file", panel.knowledge.memory.read(scope).facts.length === 1);
    await verify("Remove|checkpoint-format", "We no longer use checkpoint format. Check notes.md and retire that memory.");
    check("an explicit withdrawal after a fresh read can retire a vanished finding", !panel.knowledge.memory.read(scope).facts.length);

    await open(3, 0, "Enable");
    const ps = path.join(root, "sync.ps1"), body = "# Sync\r\nGet-Item .\n";
    fs.writeFileSync(ps, "\uFEFF" + body);
    fresh();
    script.push({ content: "", calls: [{ id: "read", name: "read_file", arguments: JSON.stringify({ path: "sync.ps1" }) }] },
      { choice: "Finding|sync-command|Sync uses Get-Item.|sync.ps1", calls: [] });
    await send({ text: "Read sync.ps1 to check the sync command." });
    check("BOM and mixed EOL PowerShell read links the finding", panel.knowledge.memory.read(scope).facts[0]?.source?.file === "sync.ps1");
    const pref = "I prefer compact interfaces.";
    script.push({ choice: "Personal|interface", calls: [] });
    await send({ text: pref });
    const both = "Which UI layout and sync command should I use?";
    fresh();
    await send({ text: both });
    check("this folder recalls the preference alongside its linked finding", JSON.stringify(asks.at(-1)).includes(pref) &&
      JSON.stringify(asks.at(-1)).includes("Sync uses Get-Item"));
    fresh(second.folder);
    await send({ text: both });
    check("untouched folder gets personal memory without the file finding or notes", JSON.stringify(asks.at(-1)).includes(pref) &&
      !JSON.stringify(asks.at(-1)).includes("Sync uses Get-Item") && !JSON.stringify(asks.at(-1)).includes(pending));
    await open(3, 3);
    await send({ text: both });
    check("Pause here excludes personal memory from this folder", !JSON.stringify(asks.at(-1)).includes(pref));
    fresh();
    const inputs = /** @type {string[][]} */ ([]);
    const askLayout = "How much space should controls occupy?";
    panel.memoryModel = () => ({ model: "embed-a", floor: 0.6 });
    panel.tools.embedFree = () => true;
    Object.assign(client1, { embeddingsEndpoint: "http://localhost/embeddings", embed: async (/** @type {any} */ request) => {
      inputs.push(request.input);
      return { vectors: request.input.map(() => [1, 2]), tokens: 10 };
    } });
    await send({ text: askLayout });
    check("keyword-only question skips embeddings", !inputs.length && !JSON.stringify(asks.at(-1)).includes(pref));
    await open(3, 4, "Enable meaning");
    check("separate consent names model and question limit", modal.includes("embed-a") && modal.includes("2,000"));
    fresh();
    await send({ text: askLayout });
    const item = panel.items().items.find((/** @type {any} */ i) => i.kind === "user");
    check("meaning chip and only approved input", item.recall.includes("meaning") &&
      JSON.stringify(inputs) === JSON.stringify([[askLayout, pref]]) && JSON.stringify(asks.at(-1)).includes(pref));
    await panel.onMessage({ type: "memoryMatches", chatId: panel.chat.id, index: item.index });
    check("inspect the question's scope, reason and excerpt", modal.includes("Personal") && modal.includes("meaning 1.00") && modal.includes(pref));
    await open(3, 4);
    fresh();
    await send({ text: askLayout });
    check("turning off meaning returns to keywords", inputs.length === 1 && !JSON.stringify(asks.at(-1)).includes(pref));
    fs.writeFileSync(ps, body);
    fresh();
    await send({ text: "Which sync command applies?" });
    check("changing just the BOM retires the finding", !JSON.stringify(asks.at(-1)).includes("Sync uses Get-Item"));
    await vscode.workspace.getConfiguration("solder").update("automaticMemory", undefined, vscode.ConfigurationTarget.Global);
  } catch (error) {
    fs.appendFileSync(log, "!!! " + String(error instanceof Error ? error.stack : error) + "\n");
    fs.writeFileSync(path.join(dir, "failed"), "");
  }
  finally {
    for (const subscription of subscriptions) {
      try { subscription.dispose(); } catch (error) { fs.appendFileSync(log, "!!! teardown " + String(error) + "\n"); }
    }
    fs.appendFileSync(log, "=== end\n");
  }
};
