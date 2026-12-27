// @ts-check
"use strict";
/**
 * Solder's entry point: the chat panel in its own side bar view, the commands, and the connection
 * check (it lists the models, then makes one tool round trip with a pretend tool, from inside the
 * extension host: what matters behind a corporate proxy).
 */
const vscode = require("vscode");
const { config: solderSettings, policy, modelAllowed, MODEL_FILTER_BROKEN } = require("./config.js");
const { GatewayClient, GatewayError } = require("./gateway.js");
const { laneOf, probeTools, withAssist } = require("./lanes.js");
const { SolderPanel, KEY } = require("./panel.js");
const { isPreviewablePath } = require("./preview.js");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const FEEDBACK_TO = "support@gremnar.com";
const FEEDBACK_SUBJECT = "VS Code Solder extension feedback or support";

/**
 * Read-only mode is how Solder starts, from 0.2.11. Someone who set Solder up before then already had it changing files:
 * once, their changes stay on (an update never puts anyone back in read-only mode). A fresh install has no endpoint of
 * its own and no key, so it starts read-only.
 * @param {vscode.ExtensionContext} context
 */
async function keepChanges(context) {
  const DONE = "readOnlySettled";
  if (context.globalState.get(DONE)) return;
  try {
    const raw = vscode.workspace.getConfiguration("solder");
    const set = raw.inspect("readOnly");
    const chosen = set && (set.globalValue !== undefined || set.workspaceValue !== undefined || set.workspaceFolderValue !== undefined);
    // Signs of Solder having been used here before read-only mode: a saved key, or saved chats. An endpoint alone
    // isn't one (a new profile can come with it filled in), and such a profile starts read-only like any other.
    let chats = false;
    try { chats = fs.readdirSync(path.join(context.globalStorageUri.fsPath, "chats")).some((name) => name.endsWith(".json")); } catch { chats = false; }
    const before = chats || !!(await context.secrets.get(KEY));
    // Nothing to keep (a fresh install, or a choice already made) is settled at the first start, policy read or not:
    // a key saved later must not turn changes on at the next start. Something to keep waits, with nothing written,
    // while the organisation's policy can't be read, since it may lock read-only mode.
    if (chosen || !before) {
      await context.globalState.update(DONE, true);
      return;
    }
    if (policy.error) return;
    if (!policy.locked("readOnly")) await raw.update("readOnly", false, vscode.ConfigurationTarget.Global);
  } catch { /* left as it is: read-only */ }
  if (policy.error) return;
  await context.globalState.update(DONE, true);
}

/**
 * The Preview command, from the user's own editor or Explorer. A file outside the workspace (or any file, in a window
 * with no folder) is asked about first, then opens static: its scripts off and only its own folder readable. Paths
 * from chat or the model don't come this way, and stay refused outside the workspace and scratch area.
 * @param {{previewFileOutcome: (full: string, options: {focus?: boolean, outside?: boolean}) => Promise<{ok: boolean, problem?: string}>}} panel
 * @param {vscode.Uri | undefined} uri
 */
async function previewFromCommand(panel, uri) {
  const target = uri?.scheme === "file" ? uri : vscode.window.activeTextEditor?.document?.uri?.scheme === "file"
    ? vscode.window.activeTextEditor.document.uri : null;
  if (!target) { vscode.window.showInformationMessage("Open an HTML, SVG, or Markdown file first to preview it in Solder."); return; }
  if (!isPreviewablePath(target.fsPath)) { vscode.window.showInformationMessage("Solder Live Preview supports .html, .htm, .svg, and .md files."); return; }
  const name = path.basename(target.fsPath);
  let outcome = await panel.previewFileOutcome(target.fsPath, { focus: true });
  if (outcome.problem === "outside") {
    const pick = await vscode.window.showWarningMessage(`Preview ${name}? It isn't in this workspace.`, { modal: true,
      detail: `${target.fsPath}\n\nIt opens static: its scripts don't run, and it can show only files from its own folder.` }, "Preview");
    if (pick !== "Preview") return;
    outcome = await panel.previewFileOutcome(target.fsPath, { focus: true, outside: true });
  }
  if (outcome.ok || outcome.problem === "superseded" || outcome.problem === "closed") return;
  // MAX_PREVIEW_BYTES in preview-host.js.
  vscode.window.showWarningMessage(outcome.problem === "tooLarge" ? `Solder can't preview ${name}: it's larger than 5 MB.`
    : outcome.problem === "unreadable" ? `Solder couldn't read ${name}.`
    : `Solder couldn't preview ${name}.`);
}

/** @param {vscode.ExtensionContext} context */
async function activate(context) {
  // The organisation's policy first: nothing connects before it's known (see policy.js).
  await policy.refresh();
  await keepChanges(context);
  const output = vscode.window.createOutputChannel("Solder");
  const panel = new SolderPanel(context, output);
  // A key saved before Solder kept the gateway with it is the gateway's that's set now: settled here, at the start,
  // before the address can be changed. Loaded into the panel too: an editor command (Explain this) or the docs index
  // can send before the side bar is ever opened, and must send the key.
  await panel.loadKey().catch(() => {});
  // Not set up yet: offer the guided setup once per start (the panel's welcome offers it too).
  panel.setup.needed().then(async (needed) => {
    if (!needed) return;
    const pick = await vscode.window.showInformationMessage("Solder isn't set up yet. It takes a minute: the gateway's address, your key and a model.",
      "Guided setup", "Later");
    if (pick === "Guided setup") await vscode.commands.executeCommand("solder.setup");
  }, () => {});
  context.subscriptions.push(
    // The key changed in another window (saved, replaced or removed): this window sends the one saved now.
    context.secrets.onDidChange(() => { panel.loadKey().catch(() => {}); }),
    output,
    vscode.window.registerWebviewViewProvider("solder.chat", panel, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("solder.setApiKey", async () => {
      const key = await vscode.window.showInputBox({ prompt: "The API key for your endpoint", password: true,
        ignoreFocusOut: true });
      if (key === undefined) return;
      await panel.savedKey.save(key);
      vscode.window.showInformationMessage(key.trim() ? "Solder: API key saved." : "Solder: API key removed.");
      await panel.refreshModels();
    }),
    vscode.commands.registerCommand("solder.checkConnection", () => checkConnection(panel.savedKey, output, () => panel.refreshModels())),
    vscode.commands.registerCommand("solder.focus", () => vscode.commands.executeCommand("solder.chat.focus")),
    vscode.commands.registerCommand("solder.setup", async () => {
      await vscode.commands.executeCommand("solder.chat.focus");
      await panel.setup.start();
    }),
    vscode.commands.registerCommand("solder.feedback", async () => {
      // Your own email app, through the system: Solder itself sends nothing. Versions only, nothing from your chats.
      // To your organisation's own address when its policy sets one (read afresh, so a new one applies at once).
      if (await policy.refresh().catch(() => false)) panel.memoryChanged();
      const where = policy.feedbackTo(FEEDBACK_TO);
      if ("problem" in where) { vscode.window.showWarningMessage(`Solder: ${where.problem}`); return; }
      const version = context.extension?.packageJSON?.version ?? "";
      const body = `\n\n\n---\nSolder ${version} · VS Code ${vscode.version} · ${process.platform} ${os.release()}\n` +
        "(For a problem: ⋯ → Copy diagnostics in Solder's panel, then paste them here.)\n";
      const link = `mailto:${where.to}?subject=${encodeURIComponent(FEEDBACK_SUBJECT)}&body=${encodeURIComponent(body)}`;
      return vscode.env.openExternal(vscode.Uri.parse(link, true));
    }),
    vscode.commands.registerCommand("solder.copyDiagnostics", async () => {
      await vscode.env.clipboard.writeText(panel.diagnostics());
      vscode.window.showInformationMessage("Solder: diagnostics copied (versions, settings in outline, and the recent log: no paths, code or keys). Paste them into your email.");
    }),
    vscode.commands.registerCommand("solder.showLog", () => output.show(true)),
    vscode.commands.registerCommand("solder.openGuide", () =>
      vscode.commands.executeCommand("markdown.showPreview", vscode.Uri.joinPath(context.extensionUri, "README.md"))),
    vscode.commands.registerCommand("solder.useFolder", async (/** @type {vscode.Uri | undefined} */ uri) => {
      await vscode.commands.executeCommand("solder.chat.focus");
      if (!(await panel.showChat())) return;
      if (uri) await panel.setFolder(uri.fsPath);
      else await panel.chooseFolder();
    }),
    vscode.commands.registerCommand("solder.explainSelection", () => panel.fromEditor("explain")),
    vscode.commands.registerCommand("solder.fixSelection", () => panel.fromEditor("fix")),
    vscode.commands.registerCommand("solder.addSelection", () => panel.fromEditor("add")),
    vscode.commands.registerCommand("solder.fixDiagnostic", (/** @type {vscode.Uri} */ uri, /** @type {vscode.Range} */ range, /** @type {readonly vscode.Diagnostic[]} */ diagnostics) =>
      panel.fixDiagnostic(uri, range, diagnostics)),
    vscode.languages.registerCodeActionsProvider({ scheme: "file" }, {
      provideCodeActions(document, range, context) {
        const relevant = (context.diagnostics || []).filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning);
        if (!relevant.length) return [];
        const action = new vscode.CodeAction("Fix with Solder", vscode.CodeActionKind.QuickFix);
        action.diagnostics = relevant;
        action.command = { command: "solder.fixDiagnostic", title: "Fix with Solder", arguments: [document.uri, range, relevant] };
        return [action];
      },
    }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.commands.registerCommand("solder.addFileToChat", async (/** @type {vscode.Uri | undefined} */ uri, /** @type {vscode.Uri[] | undefined} */ uris) => {
      const list = Array.isArray(uris) && uris.length ? uris : uri ? [uri] : [];
      if (!list.length) return;
      /** @type {Map<string, number>} */
      const sizes = new Map();
      const kept = new Array(list.length);
      let cursor = 0;
      const workers = Math.min(6, list.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        while (cursor < list.length) {
          const i = cursor++;
          const u = list[i];
          if (!u?.fsPath) continue;
          try {
            const st = await fs.promises.stat(u.fsPath);
            if (st.isFile()) { kept[i] = u; sizes.set(u.fsPath, st.size); }
          } catch { /* skip missing or unreadable entries */ }
        }
      }));
      const files = kept.filter(Boolean);
      if (!files.length) return;
      await vscode.commands.executeCommand("solder.chat.focus");
      if (!(await panel.showChat())) return;
      await panel.attachFiles(files, sizes);
      panel.focusInput();
    }),
    vscode.commands.registerCommand("solder.generateCommitMessage", (/** @type {any} */ scmArg) => panel.generateCommitMessage(scmArg)),
    vscode.commands.registerCommand("solder.previewFile", (/** @type {vscode.Uri | undefined} */ uri) => previewFromCommand(panel, uri)),
    vscode.commands.registerCommand("solder.preview.reload", () => { panel.preview.reload(); }),
    vscode.commands.registerCommand("solder.preview.selection", () => panel.addPreviewSelection()),
    vscode.commands.registerCommand("solder.preview.inspect", (/** @type {vscode.Uri | undefined} */ uri) => {
      const target = uri?.scheme === "file" ? uri : vscode.window.activeTextEditor?.document.uri;
      panel.openVisualPreview(target?.scheme === "file" ? target.fsPath : panel.preview.currentFile());
    }),
    vscode.commands.registerCommand("solder.preview.openSource", () => panel.preview.openSource()),
    vscode.commands.registerCommand("solder.preview.openInBrowser", () => panel.preview.openCurrentInBrowser()),
    vscode.commands.registerCommand("solder.preview.sendErrors", () => panel.attachCurrentPreviewErrors()),
    vscode.commands.registerCommand("solder.explainTerminal", () => panel.fromTerminal("explain")),
    vscode.commands.registerCommand("solder.fixTerminal", () => panel.fromTerminal("fix")),
    vscode.commands.registerCommand("solder.addTerminal", () => panel.fromTerminal("add")),
    vscode.commands.registerCommand("solder.attachLastTerminal", () => panel.attachLastTerminal()),
    vscode.commands.registerCommand("solder.useAsDocs", async (/** @type {vscode.Uri | undefined} */ uri) => {
      const folder = uri?.fsPath ?? (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false,
        openLabel: "Use as Solder docs" }))?.[0]?.fsPath;
      if (!folder) return;
      const about = await vscode.window.showInputBox({ title: "Solder: what's in this docs folder?",
        prompt: "A few words that tell the model when to look here (optional), for example: PX-40 schematics and the FooBus API",
        value: "" });
      if (about === undefined) return; // cancelled
      if (policy.locked("docsFolders")) { vscode.window.showInformationMessage("Your organization sets Solder's docs folders."); return; }
      const config = solderSettings();
      const list = (config.own("docsFolders", []) || []).filter((/** @type {any} */ item) =>
        String(typeof item === "string" ? item : item?.path ?? "").toLowerCase() !== folder.toLowerCase());
      list.push(about.trim() ? { path: folder, about: about.trim() } : folder);
      await config.update("docsFolders", list, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(`Solder will search ${folder} as docs. It's indexed in the background.`);
    }),
    vscode.commands.registerCommand("solder.useAsSkills", async (/** @type {vscode.Uri | undefined} */ uri) => {
      if (policy.locked("skillsFolders")) { vscode.window.showInformationMessage("Your organization sets Solder's skills folders."); return; }
      const folder = uri?.fsPath ?? (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false,
        openLabel: "Use as Solder skills", title: "Solder: a folder of your skills (one .md file each)" }))?.[0]?.fsPath;
      if (!folder || !(await panel.addSkillsFolder(folder))) return;
      const found = panel.tools.skills().filter((skill) => path.dirname(skill.path).toLowerCase() === path.resolve(folder).toLowerCase()).length;
      vscode.window.showInformationMessage(found ? `Solder now offers the ${found === 1 ? "skill" : `${found} skills`} in ${folder}.`
        : `Solder will offer the skills in ${folder}: there are none yet (each is a .md file starting with "When to use: …").`);
    }),
    vscode.commands.registerCommand("solder.newSkill", () => panel.newSkill()),
    vscode.commands.registerCommand("solder.newChat", async () => {
      await vscode.commands.executeCommand("solder.chat.focus");
      await panel.onMessage({ type: "new" });
    }),
    // What the panel's slash commands and buttons do, from the Command Palette too. Each brings the panel up first,
    // so what it does is in sight.
    ...Object.entries({
      "solder.togglePet": () => panel.command("pet", ""),
      "solder.choosePet": () => panel.choosePet(),
      "solder.openSettings": () => panel.command("settings", ""),
      "solder.openProjects": () => panel.onMessage({ type: "projects" }),
      "solder.attachFiles": () => panel.onMessage({ type: "attach" }),
      "solder.switchModel": () => panel.command("model", ""),
      "solder.setEffort": () => panel.command("effort", ""),
      "solder.renameChat": () => panel.command("rename", ""),
      "solder.forkChat": () => panel.command("fork", ""),
      "solder.compactChat": () => panel.command("compact", ""),
      "solder.reviewChanges": () => panel.command("review", ""),
    }).map(([id, run]) => vscode.commands.registerCommand(id, async () => {
      await vscode.commands.executeCommand("solder.chat.focus");
      await run();
    })),
  );
}

/**
 * @param {import("./key.js").SavedKey} savedKey @param {vscode.OutputChannel} output
 * @param {() => Promise<void>} [refresh] the panel's model list, read again after a model is marked as an Assist model
 */
async function checkConnection(savedKey, output, refresh) {
  const config = solderSettings();
  output.show(true);
  const log = (/** @type {string} */ line) => output.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);
  let client;
  try {
    policy.gate();
    client = new GatewayClient({ endpoint: config.get("endpoint", ""), apiKey: await savedKey.get() });
  } catch (error) {
    log(`Settings: ${message(error)}`);
    vscode.window.showErrorMessage(`Solder: ${message(error)} (Settings → Solder)`);
    return;
  }
  try {
    log("Listing models…");
    let models = await client.models();
    const filter = config.get("modelFilter", "");
    if (filter) {
      try { const pattern = new RegExp(filter, "i"); models = models.filter((id) => pattern.test(id)); }
      catch {
        // Your organization's filter that won't read offers nothing, here as everywhere (it fails closed).
        if (policy.locked("modelFilter")) { log(MODEL_FILTER_BROKEN); vscode.window.showErrorMessage(`Solder: ${MODEL_FILTER_BROKEN}`); return; }
        log("The model filter isn't a valid regular expression; showing every model.");
      }
    }
    log(`${models.length} model(s): ${models.join(", ") || "none"}`);
    const model = config.get("model", "") || (models.length ? await vscode.window.showQuickPick(models,
      { placeHolder: "A model for the tool round trip" }) : "");
    if (!model) return;
    const allowed = modelAllowed();
    if (allowed && !allowed(model)) {
      log(`Your organization doesn't allow the model ${model}: nothing is sent to it.`);
      vscode.window.showErrorMessage(`Solder: your organization doesn't allow the model ${model}. Pick another in the model menu.`);
      return;
    }
    const kinds = { toolModels: String(config.get("toolModels", "") || ""), assistModels: (config.get("assistModels", []) || []).map(String) };
    if (laneOf(model, kinds) === "assist") {
      log(`${model} is set as an Assist model: Solder sends it no tools (it writes its tool requests as text), so there's no tool call to test.`);
      vscode.window.showInformationMessage(`Solder: connected. ${model} is set as an Assist model, so it's used without tool calling.`);
      return;
    }
    log(`Asking ${model} to call a tool…`);
    const probe = await probeTools(client, model);
    const first = probe.first;
    log(`Reply in ${first.ms} ms: ${first.calls.length} call(s) ${first.calls.map((/** @type {any} */ c) => c.name).join(", ")}; ` +
      `${first.usage?.total_tokens ?? "?"} tokens${first.credits ? `; ${first.credits.remaining} of ${first.credits.limit} ${first.credits.bucket} left` : ""}`);
    if (!probe.calls) {
      log("The model answered without calling the tool: tool calling isn't on for it, so it's an Assist model to Solder.");
      const MARK = "Mark as an Assist model";
      const pick = await vscode.window.showWarningMessage(`Solder: ${model} answered without calling the tool, so it looks like an Assist model: one your endpoint serves without tool calling. ` +
        `Solder can still use it, with all its tools, once it's marked as one.`, MARK);
      if (pick !== MARK) return;
      if (policy.locked("assistModels") || policy.locked("toolModels")) { vscode.window.showInformationMessage("Your organization sets which models are which."); return; }
      await config.update("assistModels", withAssist(models, kinds, model), vscode.ConfigurationTarget.Global);
      await refresh?.();
      vscode.window.showInformationMessage(`Solder: ${model} is now an Assist model.`);
      return;
    }
    log(`Answer in ${probe.second.ms} ms: ${probe.used ? "it used the tool's result" : "it did NOT use the tool's result"}.`);
    vscode.window.showInformationMessage(probe.used ? `Solder: ${model} works, tool calls included.`
      : `Solder: ${model} answered but ignored the tool result. See the Solder output.`);
  } catch (error) {
    log(`Failed: ${message(error)}`);
    vscode.window.showErrorMessage(`Solder: ${message(error)}`);
  }
}

/** @param {unknown} error */
function message(error) {
  return error instanceof GatewayError ? error.message : "Something went wrong (see the developer tools console).";
}

function deactivate() {
  try { require("./worker.js").disposeWorkers(); } catch { /* ignore */ }
}

module.exports = { activate, deactivate, keepChanges, previewFromCommand };
