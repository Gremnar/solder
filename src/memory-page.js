// @ts-check
"use strict";
// The webview sees one page of automatic memories on request. Row identities,
// grant revisions and the scope binding stay here, outside chat and webview state.
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const { KnowledgeError } = require("./knowledge.js");
const rows = require("./memory-store.js");
const SIZE = 10;
const changed = () => new KnowledgeError("Memory changed. Refresh and try again.");

class MemoryPage {
  /** @param {import("./memory.js").ProjectMemory} memory @param {(f:import("./memory-store.js").Fact)=>boolean} valid */
  constructor(memory, valid) {
    this.memory = memory;
    this.valid = valid;
    this.panel = memory.panel;
    this.key = "";
    this.context = "";
    /** @type {{token:string, seq:number, offset:number, query:string}|undefined} */
    this.busy = undefined;
    this.revision = 0;
    this.refreshStatus = false;
    this.status = { mode: "off", label: "Off" };
    /** @type {{token:string, binding:string, recipient?:string, grants:string[], personal:boolean, refs:(import("./memory-store.js").Ref & {damaged?:boolean})[]}|undefined} */
    this.selection = undefined;
  }

  invalidate() {
    this.key = "";
    this.selection = undefined;
  }

  route() {
    try { return this.memory.route(this.panel.chat); } catch { return undefined; }
  }

  // A peer may change entries without changing grants. Refresh the visible
  // list without replacing the search or interrupting a native dialog.
  refresh() {
    if (this.busy) return;
    if (this.panel.settingsScreen.view) this.revision++;
    else this.refreshStatus = true;
  }

  scope() {
    const choices = this.memory.ui.choices(this.panel.chat, true);
    if (choices.length !== 1) throw new KnowledgeError("Choose a working folder in this chat to use memory.");
    return choices[0];
  }

  /** @param {import("./knowledge.js").Scope} scope */
  summary(scope) {
    const p = this.panel, enabled = this.memory.enabled;
    const [local, profile] = this.memory.ui.store.withDB(db =>
      [scope.key, "personal"].map(key => rows.settings(db, key, this.valid)));
    const route = this.route();
    const connect = !route || p.modelsProblem === "setup";
    const pause = p.settings().readOnly ? "Read-only" : p.chat.messages.some((/** @type {any} */ m) => m.meta?.personalNote)
      ? "Start a chat without a sent note" : "";
    const levels = [local, profile].map((state, i) => {
      const on = !!state.endpoint;
      // Turning memory off still permits local management. An active gateway grant
      // never authorizes showing entries in the context of a different gateway.
      const blocked = on && state.endpoint !== route?.endpoint ? "Gateway changed"
        : i && on && enabled && local.exclude ? "Paused here" : "";
      const ready = !!(on && enabled && !pause && !blocked && !connect);
      return { state, on, ready, blocked, label: !on ? "Off" : blocked || (ready ? "Ready" : "Paused") };
    });
    const ready = levels.filter(level => level.ready);
    const status = !enabled ? { mode: "off", label: "Off" }
      : connect ? { mode: "setup", label: "Set up connection and model" }
      : pause ? { mode: "paused", label: pause }
      : ready.length ? { mode: "ready", label: "Ready · " + (ready.length === 2 ? "Project and personal" : levels[0].ready ? "Project" : "Personal") }
      : levels.some(level => level.on) ? { mode: "paused", label: levels.find(level => level.on)?.label || "Paused" }
      : { mode: "setup", label: "Choose a level" };
    return { levels, status, route, connect, pause };
  }

  // Never touch SQLite on streaming updates, or for a disabled chat.
  /** @param {any} settings */
  brain(settings) {
    const p = this.panel, c = p.chat;
    const key = JSON.stringify([c.id, c.project, c.folder, c.home ?? p.store.homeOf(c), c.model, settings.model, settings.readOnly,
      settings.automaticMemory, p.modelsProblem, p.noteView, !!p.settingsScreen.view, !!p.setup.view]);
    if (key !== this.key) {
      this.key = key;
      this.selection = undefined;
      this.context = randomUUID();
      this.refreshStatus = true;
    }
    if (this.refreshStatus) {
      this.refreshStatus = false;
      try {
        this.status = settings.automaticMemory ? this.summary(this.scope()).status : { mode: "off", label: "Off" };
      } catch { this.status = { mode: "paused", label: "Check workspace and memory settings" }; }
    }
    return { ...this.status, context: this.context, revision: this.revision };
  }

  /** Best effort only. Feedback must never turn a committed change into a failed save.
   * @param {import("./memory.js").MemoryTurn} turn @param {string} action */
  activity(turn, action) {
    try {
      const p = this.panel;
      if (!p.view?.visible || p.chat !== turn.run.chat || turn.control.aborted || !this.key ||
          p.setup.view || p.projectsView || turn.recipient !== this.memory.route(p.chat).recipient) return;
      if (p.settingsScreen.view) {
        if (action !== "Read" && this.selection) { this.refresh(); p.post(); }
        return;
      }
      if (this.status.mode === "ready" && turn.indicator === this.context) void p.tryPost(p.view, {
        type: "memoryActivity", context: this.context, chatId: p.chat.id, action, at: Date.now(),
      });
    } catch { /* panel closed */ }
  }

  /** @param {any} message */
  async handle(message) {
    const p = this.panel, screen = p.settingsScreen, view = screen.view;
    const { context, seq, action, personal } = message;
    const current = () => view && view === screen.view && screen._activeTab === "memory" && !p.setup.view &&
      this.key && context === this.context && p.chat.id === message.chatId;
    if (!current() || typeof personal !== "boolean") return;
    const offset = Number.isSafeInteger(message.offset) && message.offset >= 0 ? message.offset : 0;
    const query = String(message.query || "").trim().slice(0, 100);
    const old = this.selection, request = { token: message.token, seq, offset, query };
    let notice = "";
    const reply = (/** @type {object} */ data) => {
      if (current() && p.view) void p.tryPost(p.view, { type: "memoryPage", seq: request.seq, context, notice, ...data });
    };
    try {
      if (p.syncChat() !== "same") { this.invalidate(); p.post(); return; }
      const scope = this.scope();
      if (action && this.busy) {
        // Two clicks on this page share the first dialog and its final refresh.
        // A scope change gets a fresh page and invalidates the old selection.
        if (old && old.token === message.token && old.token === this.busy.token && old.personal === personal && old.binding === scope.binding) {
          this.busy.seq = seq;
          return;
        }
        notice = "Finish the open memory action first.";
      } else if (action) {
        const entry = ["inspect", "correct", "forget"].includes(action);
        const ref = old?.refs[message.index];
        if (!old || old.token !== message.token || personal !== old.personal || old.binding !== scope.binding ||
            (entry ? !ref : !["toggle", "pause", "meaning", "review", "help"].includes(action))) throw changed();
        const check = () => {
          if (!current() || this.selection !== old || this.route()?.recipient !== old.recipient) throw changed();
          this.memory.ui.store.withDB(db => {
            if ([scope.key, "personal"].some((key, i) => rows.head(db, key).rev !== old.grants[i])) throw changed();
            if (entry && ref && !ref.damaged && !rows.unchanged(db, personal ? "personal" : scope.key, [ref])) throw changed();
          });
        };
        this.busy = request;
        try { notice = await this.memory.open(scope, personal, { action, ref: entry ? ref : undefined, check }) || ""; }
        finally { this.busy = undefined; }
        if (!current() || old !== this.selection) return;
        // Cancelled dialogs can also outlive a folder replacement or chat deletion.
        if (p.syncChat() !== "same" || this.scope().binding !== scope.binding) {
          this.invalidate(); p.post(); return;
        }
      }
      const { levels, status, route, connect, pause } = this.summary(scope);
      const level = levels[personal ? 1 : 0], { state, ready, blocked } = level;
      const key = personal ? "personal" : scope.key;
      const page = { offset, query, limit: SIZE, more: false };
      const result = blocked ? undefined : this.memory.ui.store.withDB(db => {
        db.exec("BEGIN");
        if ([scope.key, "personal"].some((k, i) => rows.head(db, k).rev !== levels[i].state.rev)) throw changed();
        return rows.read(db, key, this.valid, undefined, page);
      });
      const facts = result?.facts || [], damaged = result?.damaged || [];
      let embedding;
      try { if (ready) embedding = this.memory.search.config(state.endpoint); } catch { /* unavailable */ }
      const review = state.reviewModel;
      const clash = personal && levels[0].ready && levels[0].state.reviewModel && levels[0].state.reviewModel !== review;
      let reviewer = "";
      if (review) {
        reviewer = "Paused";
        try { if (ready && !clash && this.memory.candidates().includes(review)) reviewer = review; } catch { /* unavailable */ }
      }
      // A click can overtake a focus refresh's reply. Keep the visible token
      // only when that same page still authorizes exactly the same actions.
      const selection = { token: old?.token ?? "", binding: scope.binding, recipient: route?.recipient, grants: levels.map(l => l.state.rev), personal,
        refs: [...facts.map(f => ({ id: String(f.id), rev: String(f.rev) })), ...damaged.map(ref => ({ ...ref, damaged: true }))] };
      const same = !action && old && message.token === old.token && isDeepStrictEqual(old, selection);
      // A delayed focus state can also arrive after the click. Keep the dialog's
      // selection intact and let its answer refresh the latest equivalent request.
      if (same && this.busy && this.busy.token === message.token && this.busy.offset === offset && this.busy.query === query) {
        this.busy.seq = seq;
        return;
      }
      if (!same || this.busy) selection.token = randomUUID();
      this.selection = selection;
      this.status = status;
      const folder = path.basename(scope.folder) || path.parse(scope.folder).root.toUpperCase();
      reply({ token: selection.token, folder, origin: route?.origin, connect, pause, blocked, ready,
        levels: levels.map(l => ({ on: l.on, label: l.label })), excluded: !!levels[0].state.exclude,
        meaning: state.meaning ? (state.meaning === embedding?.grant ? embedding?.model : "Paused") : "",
        review: reviewer,
        embed: embedding?.model, more: page.more, size: SIZE,
        items: [...facts.map(({ topic, text, updated, pinned, kind }) => ({ topic, text, updated, pinned, kind })),
          ...damaged.map(() => ({ damaged: true }))] });
    } catch (error) {
      if (current() && this.selection === old) {
        this.selection = undefined;
        reply({ error: error instanceof KnowledgeError ? error.message : "Memory unavailable. Check the working folder and try again." });
      }
    }
  }
}

module.exports = { MemoryPage };
