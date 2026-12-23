// @ts-check
"use strict";
// Only native pickers see unsent notes. The webview gets a removable chip with
// a one-use handle, never a note body, filesystem location or database id.
const { ProjectMemory } = require("./memory.js");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { MAX_NOTES, Knowledge, KnowledgeError, scopes, snapshot, freshness, problem, sharePath } = require("./knowledge.js");

/** @typedef {import("./knowledge.js").Scope} Scope */
/** @typedef {import("./knowledge.js").Note} Note */
/** @typedef {import("./knowledge.js").Source} Source */

const STALE = "The source changed or is unavailable. Review the note and relink or remove its source first.";
const MOVED = "The chat, note or folder changed. Open Project knowledge again.";
const HISTORY = "Sent text stays in chat history and can be resent, summarised or forked. Forgetting a note cannot retract sent text.";

/** @param {Source|null} source */
function location(source) { return source ? source.file + ":" + source.line : "No source"; }

/** @param {unknown} error */
function warning(error) {
  return error instanceof KnowledgeError ? error.message : "Couldn't access local project knowledge. Check the folder and policy.";
}

/**
 * Desktop can expose local global storage through vscode-userdata. Corroborate
 * its location with the host's file-backed workspace storage. Never derive a
 * replacement path for the database or follow a redirected profile directory.
 * @param {typeof import("vscode")} api @param {import("vscode").ExtensionContext} context @param {string} storage
 */
function isLocalKnowledgeStorage(api, context, storage) {
  const uri = context.globalStorageUri;
  if (uri.fsPath !== storage || uri.authority || uri.query || uri.fragment) return false;
  if (uri.scheme === "file") return process.platform !== "win32" || /^[a-z]:\\/i.test(storage);
  const ws = context.storageUri, id = context.extension?.id;
  if (uri.scheme !== "vscode-userdata" || api.env.appHost !== "desktop" || !api.UIKind || api.env.uiKind !== api.UIKind.Desktop ||
      !api.workspace.workspaceFolders?.length || context.extensionUri?.scheme !== "file" || context.extensionUri.authority || id !== "gremnar.solder" ||
      !ws || ws.scheme !== "file" || ws.authority || ws.query || ws.fragment || path.basename(ws.fsPath) !== id ||
      ws.fsPath !== path.normalize(ws.fsPath) ||
      context.globalStoragePath !== storage || !/^[a-z]:\\/i.test(storage)) return false;
  const workspaces = path.dirname(path.dirname(ws.fsPath));
  if (path.basename(workspaces) !== "workspaceStorage" ||
      storage !== path.join(path.dirname(workspaces), "globalStorage", id)) return false;
  try {
    const dir = fs.lstatSync(storage, { throwIfNoEntry: false }) ? storage : path.dirname(storage);
    const real = fs.realpathSync.native(dir);
    return real[0].toLowerCase() === dir[0].toLowerCase() && real.slice(1) === dir.slice(1);
  } catch { return false; }
}

class KnowledgeUI {
  /** @param {typeof import("vscode")} api @param {import("./panel.js").SolderPanel} panel @param {()=>void} gate */
  constructor(api, panel, gate) {
    this.api = api;
    this.panel = panel;
    this.gate = () => {
      try { gate(); }
      catch { throw new KnowledgeError("Solder couldn't read organization policy. Attaching or sending a note is unavailable."); }
    };
    this.storage = panel.context.globalStorageUri.fsPath;
    this.store = new Knowledge(this.storage);
    this.memory = new ProjectMemory(this);
    /** @type {Map<string, {binding:string, recipient:string, id:string, rev:string, chip:{id:string, label:string, tokens:number, knowledge:boolean}}>} */
    this.pending = new Map();
  }

  choices(chat = this.panel.chat, automatic = false) {
    if (chat.project && !this.panel.projects.has(chat.project)) throw new KnowledgeError(MOVED);
    if (chat.home === undefined && this.panel.store?.homeOf) chat = { ...chat, home: this.panel.store.homeOf(chat) };
    const { workspace, env } = this.api;
    const shares = process.platform === "win32" && env.appHost === "desktop" && !!this.api.UIKind && env.uiKind === this.api.UIKind.Desktop;
    // A file URI's authority can be the server of a share opened by the user.
    // A remote extension host or a virtual workspace is still ineligible.
    const remote = !!env.remoteName || env.appHost === "web" || !!workspace.workspaceFolders?.some(({ uri }) =>
      uri.scheme !== "file" || uri.query || uri.fragment ||
      (uri.authority && (!shares || sharePath(uri.fsPath).split("\\")[2] !== uri.authority.toLowerCase())));
    if (workspace.isTrusted && !remote && !isLocalKnowledgeStorage(this.api, this.panel.context, this.storage))
      throw new KnowledgeError("Project knowledge needs local Solder storage. Use a local VS Code desktop profile and folder.");
    return scopes({ roots: this.panel.tools.roots(), chat, storage: this.storage, trusted: workspace.isTrusted, remote, shares }, automatic);
  }

  /** Recheck across every user interaction. @param {string} binding */
  current(binding) {
    if (this.panel.syncChat() === "gone") { this.panel.post(); throw new KnowledgeError(MOVED); }
    const scope = this.choices().find((item) => item.binding === binding);
    if (!scope) throw new KnowledgeError(MOVED);
    return scope;
  }

  dirty() {
    return this.api.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === "file").map((d) => d.uri.fsPath);
  }

  /** @param {Scope} scope @param {Note} note */
  detail(scope, note) {
    const state = note.source ? location(note.source) + " · " + freshness(scope, note.source, this.dirty()) : "No source";
    return [scope.root, new Date(note.updated).toLocaleString() + " · " + state, note.text].join("\n\n");
  }

  /** @param {Scope} scope @param {Source|null} source */
  checkSource(scope, source) {
    if (source && freshness(scope, source, this.dirty()) !== "Unchanged") throw new KnowledgeError(STALE);
  }

  /** @param {Scope} scope @param {string} kind @param {Note} [previous] */
  async edit(scope, kind, previous) {
    const win = this.api.window;
    if (!previous) {
      const { notes, damaged } = this.store.inspect(scope);
      if (notes.length + damaged.length >= MAX_NOTES) throw new KnowledgeError("This folder has 100 notes. Forget one to make room.");
    }
    const text = await win.showInputBox({ title: kind + " · " + scope.root, value: previous?.text,
      prompt: "One line, up to 2,000 characters. Keep credentials and sensitive details out.", validateInput: (value) => problem(value) || null });
    if (!text?.trim()) return;
    this.current(scope.binding);
    const editor = win.activeTextEditor;
    const file = editor?.document.uri.scheme === "file" ? editor.document.uri.fsPath : "";
    const line = (editor?.selection.active.line ?? 0) + 1;
    const options = [
      ...(previous?.source ? [{ label: "Keep original link and fingerprint", action: "keep", detail: location(previous.source) }] : []),
      { label: previous?.source ? "Remove source link" : "Save without a source", action: "none" },
      ...(file ? [{ label: "Link current file at line " + line, detail: file, action: "link" }] : []),
    ];
    const pick = await win.showQuickPick(options, { title: "Source for this " + kind.toLowerCase(), placeHolder: "Only the link and file hash are saved" });
    if (!pick) return;
    this.current(scope.binding);
    const source = pick.action === "link" ? snapshot(scope, file, line, this.dirty()) : pick.action === "keep" ? previous?.source ?? null : null;
    const confirmed = await win.showWarningMessage("Save this " + kind.toLowerCase() + " locally?", { modal: true,
      detail: [scope.root, location(source), text.trim(), "Stored as plain text in this VS Code profile, outside the project. Nothing is sent."].join("\n\n") }, "Save");
    if (confirmed !== "Save") return;
    this.current(scope.binding);
    if (pick.action === "link") this.checkSource(scope, source);
    this.store.save(scope, { kind, text, source }, previous);
    if (previous) this.invalidate(previous);
    win.showInformationMessage(kind + " saved to local project knowledge.");
  }

  /** @param {Pick<Note,"id">} note */
  invalidate(note) {
    const before = this.pending.size;
    for (const [chatId, ref] of this.pending) if (ref.id === note.id) this.pending.delete(chatId);
    if (this.pending.size < before) this.api.window.showInformationMessage("The old note was removed from pending messages. Review the draft before sending.");
    this.panel.post();
  }

  /** @param {Scope} scope @param {Note} note */
  async actions(scope, note) {
    const win = this.api.window;
    const status = freshness(scope, note.source, this.dirty());
    const stale = !!note.source && status !== "Unchanged";
    const action = await win.showQuickPick([
      { label: "View full note", action: "view", detail: note.text },
      ...(!stale ? [{ label: "Attach to this chat…", action: "attach", detail: "One note at a time. Review before Send." }] : []),
      ...(note.source && status !== "Unavailable" ? [{ label: "Open source", action: "open", detail: location(note.source) + " · " + status }] : []),
      { label: "Edit note or source…", action: "edit", detail: stale ? STALE : "Change text, relink to the current editor or remove the link" },
      { label: "Forget…", action: "forget" },
    ], { title: note.kind + " · " + status, placeHolder: note.text });
    if (!action) return;
    this.current(scope.binding);
    this.store.read(scope, note);
    switch (action.action) {
      case "view":
        await win.showInformationMessage(note.kind, { modal: true, detail: this.detail(scope, note) });
        return;
      case "open": {
        if (!note.source || freshness(scope, note.source, this.dirty()) === "Unavailable") throw new KnowledgeError(STALE);
        const uri = this.api.Uri.file(path.join(scope.folder, note.source.file));
        const line = note.source.line - 1;
        await win.showTextDocument(uri, { preview: true, selection: new this.api.Range(line, 0, line, 0) });
        return;
      }
      case "edit": return this.edit(scope, note.kind, note);
      case "forget":
        if (await win.showWarningMessage("Forget this local note?", { modal: true, detail: this.detail(scope, note) + "\n\n" + HISTORY }, "Forget") !== "Forget") return;
        this.store.forget(this.current(scope.binding), note);
        this.invalidate(note);
        return;
      case "attach": {
        const chat = this.panel.chat;
        const recipient = this.panel.knowledgeRecipient(chat);
        const replace = this.pending.has(chat.id) ? "Replace attached note" : "Attach";
        const consent = await win.showWarningMessage("Attach to “" + chat.title + "”?", { modal: true,
          detail: this.detail(scope, note) + "\n\nSend to " + JSON.parse(recipient).model +
            " includes the note text as a paste. Other enabled chips apply separately. " + HISTORY }, replace);
        if (consent !== replace) return;
        this.gate();
        this.current(scope.binding);
        if (recipient !== this.panel.knowledgeRecipient(chat)) throw new KnowledgeError(MOVED);
        this.store.read(scope, note);
        this.checkSource(scope, note.source);
        if (this.panel.isChatBusy(chat.id)) throw new KnowledgeError("Wait for this reply to finish before attaching a note.");
        this.pending.set(chat.id, { binding: scope.binding, recipient, id: note.id, rev: note.rev,
          chip: { id: crypto.randomUUID(), knowledge: true, label: "Project · " + note.kind, tokens: Math.ceil(note.text.length / 4) } });
        this.panel.post();
        this.panel.view?.webview.postMessage({ type: "focusInput" });
      }
    }
  }

  async open() {
    const win = this.api.window;
    try {
      const choices = this.choices();
      const scope = choices.length === 1 ? choices[0] : (await win.showQuickPick(
        choices.map((item) => ({ label: item.folder, scope: item })), { title: "Choose one workspace folder for project knowledge" }))?.scope;
      if (!scope) return;
      const { notes, damaged } = this.store.inspect(this.current(scope.binding));
      const automatic = this.choices(this.panel.chat, true);
      const target = automatic.length === 1 ? automatic[0] : undefined;
      const rows = [
        ...["Decision", "Finding"].map((kind) => ({ label: "Save a " + kind.toLowerCase() + "…", kind, note: undefined })),
        { label: "Project memory…", kind: "memory", note: undefined,
          detail: target ? this.memory.status(target) : "Set a working folder to use automatic memory." },
        { label: "Personal memory…", kind: "personal", note: undefined,
          detail: target ? this.memory.status(target, true) : "Set a working folder to use automatic memory." },
        ...(damaged.length ? [{ label: "Forget unreadable notes… (" + damaged.length + ")", kind: "", note: undefined }] : []),
        ...notes.map((note) => ({ label: note.kind + " · " + note.text, description: new Date(note.updated).toLocaleDateString(),
          detail: location(note.source), kind: note.kind, note })),
      ];
      const row = await win.showQuickPick(rows, { title: "Project knowledge · " + scope.root,
        placeHolder: "Manual notes stay private until Send · Search " + notes.length + " notes by text or source", matchOnDetail: true });
      if (!row) return;
      this.current(scope.binding);
      if (row.kind === "memory" || row.kind === "personal") {
        if (!target) throw new KnowledgeError("Set a working folder to use automatic memory in this chat.");
        return await this.memory.open(target, row.kind === "personal");
      }
      if (!row.kind) {
        if (await win.showWarningMessage("Forget " + damaged.length + " unreadable notes?", { modal: true, detail: scope.root }, "Forget") !== "Forget") return;
        for (const ref of damaged) {
          this.store.forget(this.current(scope.binding), ref);
          this.invalidate(ref);
        }
      } else if (row.note) await this.actions(scope, this.store.read(scope, row.note));
      else await this.edit(scope, row.kind);
    } catch (error) { win.showWarningMessage(warning(error)); }
  }

  /** @param {string} handle */
  async preview(handle) {
    try {
      const ref = this.pending.get(this.panel.chat.id);
      if (!ref || ref.chip.id !== handle) return;
      const scope = this.current(ref.binding);
      const note = this.store.read(scope, ref);
      await this.api.window.showInformationMessage(note.kind, { modal: true, detail: this.detail(scope, note) + "\n\n" + HISTORY });
    } catch (error) { this.api.window.showWarningMessage(warning(error)); }
  }

  /** Called synchronously at explicit composer Send, never a steer, command or retry.
   * @param {string} chatId @param {string} handle */
  forSend(chatId, handle, preparing = false) {
    const ref = this.pending.get(chatId);
    if (!ref || ref.chip.id !== handle || chatId !== this.panel.chat.id) throw new KnowledgeError(MOVED);
    if (!preparing && this.panel.isChatBusy(chatId)) throw new KnowledgeError("Wait for this reply to finish before sending a note.");
    this.gate();
    const scope = this.current(ref.binding);
    if (ref.recipient !== this.panel.knowledgeRecipient(this.panel.chat)) throw new KnowledgeError("The model or endpoint changed.");
    const note = this.store.read(scope, ref);
    this.checkSource(scope, note.source);
    return { text: note.text, label: ref.chip.label, binding: ref.binding, recipient: ref.recipient };
  }
}

module.exports = { KnowledgeUI, warning };
