// @ts-check
"use strict";
/**
 * VS Code & Panel controller for Solder's Alloy-parity Brain.
 *
 * Keeps all strictly local state (`brain-state.json`, `brain-queue.sqlite`, `brain-vectors.sqlite`)
 * inside `<globalStorage>`, never inside `<brainFolder>`. Zero workspace-folder path checks.
 */
const fs = require("node:fs");
const path = require("node:path");
const { Brain, exportLegacyKnowledge, importLegacyPersonalToWiki } = require("./brain.js");
const { digest, resolveLinks } = require("./brain-wiki.js");
const { formatEvidence, recallVersion } = require("./brain-recall.js");
const { parseProposal, MAX_MANUAL_BATCH } = require("./brain-queue.js");
const { logicalProject } = require("./projects.js");
const { laneOf } = require("./lanes.js");

/** @param {string} model @returns {boolean} */
function defaultEmbeddingAllowed(model) {
  try {
    return require("./config.js").embeddingAllowed(model);
  } catch {
    return true;
  }
}

const RECALLED_CHANGED_ERROR = "A recalled Brain page changed. Send again to use the latest version.";
const IDLE_DELAY_MS = 2_000;
const REVIEW_TIMEOUT_MS = 25_000;

const MAINTENANCE_PROMPT = [
  "You are reviewing queued Brain maintenance evidence for Solder.",
  "Return ONLY one strict JSON object with a single key \"changes\":",
  "  {\"changes\": []}  if no durable update is warranted, OR",
  "  {\"changes\": [{\"action\": \"save\", \"title\": \"...\", \"body\": \"...\", \"category\": \"...\", \"scope\": \"global|project|chat\", \"summary\": \"...\", \"id\": \"<optional existing 32-hex id>\", \"revision\": \"<required when id is set>\"}]}",
  "  OR {\"changes\": [{\"action\": \"archive\", \"id\": \"<32-hex id>\", \"revision\": \"<current revision>\"}]}",
  "Rules: at most 1 edit; no markdown fences; no commentary; no duplicate keys; never store credentials or secrets.",
].join("\n");

/** @param {string} storageDir */
function stateFilePath(storageDir) {
  return path.join(storageDir, "brain-state.json");
}

/** @param {string} storageDir @returns {{consentedEndpointHash: string, embedConsentedHash: string, legacyDismissed: boolean}} */
function loadLocalState(storageDir) {
  try {
    const raw = fs.readFileSync(stateFilePath(storageDir), "utf8");
    const parsed = JSON.parse(raw);
    return {
      consentedEndpointHash: typeof parsed?.consentedEndpointHash === "string" ? parsed.consentedEndpointHash : "",
      embedConsentedHash: typeof parsed?.embedConsentedHash === "string" ? parsed.embedConsentedHash : "",
      legacyDismissed: parsed?.legacyDismissed === true,
    };
  } catch {
    return { consentedEndpointHash: "", embedConsentedHash: "", legacyDismissed: false };
  }
}

/** @param {string} storageDir @param {Record<string, any>} data */
function saveLocalState(storageDir, data) {
  fs.mkdirSync(storageDir, { recursive: true });
  const file = stateFilePath(storageDir);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try { fs.renameSync(tmp, file); } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/** @param {string} endpoint */
function originOf(endpoint) {
  try { return new URL(endpoint).origin; } catch { return endpoint || "(not set)"; }
}

class BrainService {
  /**
   * @param {any} api VS Code API (or test double)
   * @param {any} panel SolderPanel (or test double)
   * @param {() => void} [gate] Policy gate callback
   * @param {{ embeddingAllowed?: (model: string) => boolean }} [opts]
   */
  constructor(api, panel, gate = () => {}, opts = {}) {
    this.api = api;
    this.panel = panel;
    this.gate = gate;
    this._embeddingAllowed = opts.embeddingAllowed || defaultEmbeddingAllowed;
    this._brain = /** @type {Brain | null} */ (null);
    this._brainKey = "";
    this._revision = 0;
    this._reviewing = false;
    /** @type {AbortController | null} */
    this._reviewAbort = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._idleTimer = null;
    /** @type {Map<string, any[]>} In-flight current-turn recalled rows by chatId */
    this._turnRows = new Map();
    /** @type {Map<string, Map<string, [string, string]>>} In-flight current-turn versions by chatId */
    this._turnVersions = new Map();
  }

  get storageDir() {
    return path.resolve(this.panel.context.globalStorageUri.fsPath);
  }

  /** Effective Brain folder: configured `brainFolder` or `<globalStorage>/brain`. */
  get brainFolder() {
    const configured = String(this.panel.settings?.().brainFolder || "").trim();
    return configured ? path.resolve(configured) : path.join(this.storageDir, "brain");
  }

  get enabled() {
    return this.panel.settings?.().automaticMemory === true && this.api.workspace?.isTrusted !== false;
  }

  get readOnly() {
    return this.panel.settings?.().readOnly !== false;
  }

  get endpoint() {
    return String(this.panel.settings?.().endpoint || "").trim();
  }

  get endpointHash() {
    return this.endpoint ? digest(this.endpoint) : "";
  }

  /** Lazily create or refresh the Brain facade when folder/endpoint/embed/mode changes. */
  brain() {
    const s = this.panel.settings?.() || {};
    const folder = this.brainFolder;
    const ep = String(s.endpoint || "").trim();
    const embedModel = String(s.embeddingModel || "").trim();
    const floor = Number(s.meaningFloor || 0);
    const ro = s.readOnly !== false;
    const key = JSON.stringify([folder, ep, embedModel, floor, ro]);
    if (!this._brain || this._brainKey !== key) {
      const prev = this._brain;
      this._brain = new Brain({
        brainFolder: folder,
        localStorage: this.storageDir,
        writable: !ro,
        readOnly: ro,
        endpoint: ep,
        embedModel,
        meaningFloor: floor,
      });
      this._brainKey = key;
      if (prev) prev.replay.bumpGeneration();
    }
    return this._brain;
  }

  /** Reset in-memory replay and cancel pending idle review when settings/route/policy change. */
  reset() {
    this.cancelReview();
    this._brain?.replay.bumpGeneration();
    this._brain = null;
    this._brainKey = "";
    this._turnRows.clear();
    this._turnVersions.clear();
    this._revision++;
  }

  cancelReview() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    if (this._reviewAbort) { this._reviewAbort.abort(); this._reviewAbort = null; }
  }

  /** Clear replay cache for one chat (on edit, delete, fork, model switch). @param {string} chatId */
  clearChat(chatId) {
    if (!chatId) return;
    this._brain?.replay.clearChat(chatId);
    this._turnRows.delete(chatId);
    this._turnVersions.delete(chatId);
  }

  /** Logical project metadata for a chat (pure JSON read, zero workspace-folder path checks). @param {any} chat */
  projectContext(chat) {
    const chatId = String(chat?.id || "");
    const proj = chat?.project ? logicalProject(chat.project) : null;
    return {
      chatId,
      projectId: proj?.id || "",
      projectTitle: proj?.title || "",
    };
  }

  /** Whether gateway endpoint consent is already recorded for the current endpoint. */
  hasEndpointConsent() {
    const epHash = this.endpointHash;
    if (!epHash) return false;
    return loadLocalState(this.storageDir).consentedEndpointHash === epHash;
  }

  /** Record gateway endpoint consent locally (never in brainFolder). @param {string} [endpoint] */
  grantEndpointConsent(endpoint = this.endpoint) {
    if (!endpoint) return false;
    const state = loadLocalState(this.storageDir);
    state.consentedEndpointHash = digest(endpoint);
    saveLocalState(this.storageDir, state);
    this._revision++;
    return true;
  }

  /** Prompt once if switching to a new gateway endpoint before sending Brain context there. */
  async ensureEndpointConsent(interactive = true) {
    if (!this.enabled) return false;
    const ep = this.endpoint;
    if (!ep) return false;
    if (this.hasEndpointConsent()) return true;
    if (!interactive) return false;
    const origin = originOf(ep);
    const answer = await this.api.window.showWarningMessage(
      `Allow Solder's Brain to send relevant excerpts to ${origin}?`,
      {
        modal: true,
        detail: `Brain pages stay in ${this.brainFolder}. Relevant excerpts and Brain tool results will be sent to models at ${origin}. Keep secrets out of Brain pages.`,
      },
      "Allow"
    );
    if (answer !== "Allow") return false;
    this.grantEndpointConsent(ep);
    return true;
  }

  /** Separate billing confirmation before turning on `solder.brainEmbed`. */
  async confirmEmbedConsent() {
    const s = this.panel.settings?.() || {};
    const ep = this.endpoint;
    const model = String(s.embeddingModel || "").trim();
    if (!ep || !model) {
      throw new Error("Configure a gateway endpoint and Embeddings model in Settings -> Docs / RAG first.");
    }
    if (!this._embeddingAllowed(model)) {
      throw new Error("Your organization policy does not allow embeddings with this model.");
    }
    const grantHash = digest(`${ep}\0${model}`);
    const state = loadLocalState(this.storageDir);
    if (state.embedConsentedHash === grantHash) return true;
    const answer = await this.api.window.showWarningMessage(
      "Enable Brain meaning search?",
      {
        modal: true,
        detail: `${model} at ${originOf(ep)} will receive Brain page sections and search queries. Embeddings can cost tokens and share your daily embedding budget. Vectors stay local in brain-vectors.sqlite.`,
      },
      "Enable meaning search"
    );
    if (answer !== "Enable meaning search") return false;
    state.embedConsentedHash = grantHash;
    saveLocalState(this.storageDir, state);
    this._revision++;
    return true;
  }

  /** Embedding model allowed for Brain meaning search under current policy and model filter, or null. */
  allowedEmbeddingModel() {
    const s = this.panel.settings?.() || {};
    const model = String(s.embeddingModel || "").trim();
    if (!model || !this._embeddingAllowed(model)) return null;
    return { model };
  }

  /** Whether meaning search is actively allowed and consented for the current gateway + embedding model. */
  canEmbed() {
    const s = this.panel.settings?.() || {};
    const model = String(s.embeddingModel || "").trim();
    if (!this.enabled || !s.brainEmbed || !this.endpoint || !model || !this._embeddingAllowed(model)) return false;
    const grantHash = digest(`${this.endpoint}\0${model}`);
    return loadLocalState(this.storageDir).embedConsentedHash === grantHash;
  }

  /** Embed a batch of strings through Solder's gateway client. @param {string[]} texts */
  async _embedTexts(texts) {
    const s = this.panel.settings?.() || {};
    const model = String(s.embeddingModel || "").trim();
    const client = this.panel.client?.();
    if (!client || typeof client.embed !== "function" || !model) {
      throw new Error("Embeddings client is unavailable.");
    }
    const res = await client.embed(model, texts);
    return Array.isArray(res) ? res : (res?.vectors || res?.embeddings || []);
  }

  /** Fast header indicator state: reads local `brain-queue.sqlite` only (NEVER scans `brainFolder`). */
  headerState() {
    const s = this.panel.settings?.() || {};
    const trusted = this.api.workspace?.isTrusted !== false;
    const on = s.automaticMemory === true;
    const ro = s.readOnly !== false;
    let pendingCount = 0;
    const queueDb = path.join(this.storageDir, "brain-queue.sqlite");
    if (fs.existsSync(queueDb)) {
      try {
        pendingCount = this.brain().queue.list({ status: "pending", limit: 100 }).length;
      } catch { pendingCount = 0; }
    }
    const mode = !on ? "off"
      : !trusted ? "paused"
      : !this.endpoint || !this.hasEndpointConsent() ? "setup"
      : ro ? "readonly"
      : "ready";
    const label = !on ? "Off"
      : !trusted ? "Restricted workspace"
      : !this.endpoint ? "Choose a gateway in Connection"
      : !this.hasEndpointConsent() ? "Needs gateway confirmation"
      : ro ? "Read-only"
      : pendingCount > 0 ? `On · ${pendingCount} queued`
      : "On";
    return {
      mode,
      label,
      pendingCount,
      context: `${this.brainFolder}|${this.panel.chat?.id || ""}|${this.panel.chat?.project || ""}`,
      revision: this._revision,
    };
  }

  /** Legacy `knowledge.sqlite` summary for the one-time Settings -> Memory banner. */
  legacyStatus() {
    const state = loadLocalState(this.storageDir);
    if (state.legacyDismissed) return { show: false, notes: 0, personal: 0, project: 0 };
    const legacyPath = path.join(this.storageDir, "knowledge.sqlite");
    const exp = exportLegacyKnowledge(legacyPath);
    const total = exp.notes.length + exp.personal.length + exp.project.length;
    return {
      show: exp.exists && total > 0,
      notes: exp.notes.length,
      personal: exp.personal.length,
      project: exp.project.length,
    };
  }

  /** Flash brief activity indicator on the header Brain button. @param {string} label */
  flash(label) {
    this._revision++;
    this.panel.flashBrain?.(label);
  }

  /** Active Brain capabilities for a chat/turn. @param {any} chat */
  active(chat) {
    const s = this.panel.settings?.() || {};
    if (!this.enabled || !this.endpoint || !this.hasEndpointConsent()) {
      return { enabled: false, readOnly: true, recallEnabled: false, mode: "off", accessKey: "", brainIntro: "", pcNote: "" };
    }
    const ro = s.readOnly !== false;
    const b = this.brain();
    const ctx = this.projectContext(chat);
    return {
      enabled: true,
      readOnly: ro,
      recallEnabled: s.brainRecall !== false,
      mode: ro ? "read" : "write",
      accessKey: `${this.brainFolder}\0${this.endpointHash}\0${ro ? "r" : "w"}\0${ctx.projectId}\0${this.canEmbed() ? s.embeddingModel : ""}`,
      brainIntro: b.introduction({ readOnly: ro }),
      pcNote: b.pcContext(),
    };
  }

  /** Return Engine-ready host adapter for Brain tools, recall, replay, revalidation, and triggers. */
  engineAdapter() {
    return {
      active: (/** @type {any} */ chat) => this.active(chat),

      toolDefinitions: (/** @type {any} */ chat) => {
        const st = this.active(chat);
        return st.enabled ? this.brain().toolDefinitions({ readOnly: st.readOnly }) : [];
      },

      recall: async (/** @type {any} */ chat, /** @type {number} */ turnIndex, /** @type {string} */ text) => {
        const st = this.active(chat);
        if (!st.enabled || !st.recallEnabled) return null;
        const b = this.brain();
        const ctx = this.projectContext(chat);
        const embedQuery = this.canEmbed()
          ? async (/** @type {string} */ q) => (await this._embedTexts([q]))[0]
          : undefined;
        const res = await b.recall(text, ctx, { embedQuery });
        this._turnRows.set(chat.id, res.rows);
        this._turnVersions.set(chat.id, res.versions);
        if (res.rows.length) {
          this.flash(`Recalled ${res.rows.length}`);
        }
        return {
          rows: res.rows,
          versions: res.versions,
          receipt: res.rows.length ? {
            pages: res.rows.map((r) => ({
              id: r.id,
              title: r.title,
              scope: r.scope,
              reason: r.reason,
              excerpt: r.excerpt,
            })),
          } : null,
        };
      },

      applyToolReplay: (/** @type {any} */ chat, /** @type {any[]} */ cleanMessages, /** @type {number} */ currentTurnIndex) => {
        const st = this.active(chat);
        if (!st.enabled) return { messages: cleanMessages, injectedTurns: [], bytesUsed: 0 };
        const b = this.brain();
        const rows = this._turnRows.get(chat.id) || [];
        const versions = this._turnVersions.get(chat.id);
        const compaction = chat?.compaction?.through || 0;
        const res = b.replay.applyToolReplay(chat.id, cleanMessages, currentTurnIndex, rows, {
          accessKey: st.accessKey,
          compaction,
          newVersions: versions,
        });
        // Clear pending newRows after recording them on currentTurnIndex so subsequent steps replay cleanly
        if (rows.length) {
          this._turnRows.delete(chat.id);
          this._turnVersions.delete(chat.id);
        }
        return res;
      },

      assistEvidence: (/** @type {any} */ chat, /** @type {boolean} */ stateful) => {
        const st = this.active(chat);
        if (!st.enabled) return "";
        const rows = this._turnRows.get(chat.id) || [];
        if (!rows.length) return "";
        const b = this.brain();
        const compaction = chat?.compaction?.through || 0;
        const chosen = stateful
          ? b.replay.filterAssistHeld(chat.id, rows, { accessKey: st.accessKey, compaction })
          : rows;
        const versions = this._turnVersions.get(chat.id);
        if (chosen.length && versions) {
          b.replay.record(chat.id, Math.max(0, (chat.messages?.length || 1) - 1), chosen, versions, {
            accessKey: st.accessKey,
            compaction,
          });
        }
        this._turnRows.delete(chat.id);
        this._turnVersions.delete(chat.id);
        return formatEvidence(chosen);
      },

      revalidate: (/** @type {any} */ chat) => {
        const st = this.active(chat);
        if (!st.enabled) return;
        const ctx = this.projectContext(chat);
        const check = this.brain().revalidateReplay(chat.id, ctx);
        if (check.changed) {
          throw new Error(RECALLED_CHANGED_ERROR);
        }
      },

      runTool: async (/** @type {any} */ chat, /** @type {string} */ name, /** @type {any} */ args, /** @type {AbortSignal} */ signal) => {
        const st = this.active(chat);
        if (!st.enabled) {
          return { output: "Brain is not enabled in this chat.", summary: `${name}: unavailable`, failed: true };
        }
        const b = this.brain();
        const ctx = this.projectContext(chat);
        const embedQuery = this.canEmbed()
          ? async (/** @type {string} */ q) => (await this._embedTexts([q]))[0]
          : undefined;
        const chats = name === "recall_history" ? this._historyChats(chat) : undefined;
        try {
          const result = await b.dispatchTool(name, args || {}, {
            chatId: ctx.chatId,
            projectId: ctx.projectId,
            ownerTitle: ctx.projectTitle,
            readOnly: st.readOnly,
            messages: chat?.messages || [],
            chats,
            embedQuery,
            signal,
          });
          if (name === "brain_page" && (args?.action === "save" || args?.action === "archive")) {
            this.flash(args.action === "archive" ? "Archived" : "Saved");
            // Drop modified page from replay before the next step
            if (result?.id) b.replay.evictPage(chat.id, result.id);
          } else if (name === "queue_brain_maintenance") {
            this.flash("Queued");
          }
          const output = typeof result === "string" ? result : JSON.stringify(result, null, 2);
          const summary = name === "brain_page"
            ? `brain_page · ${args?.action || ""}${result?.title ? " · " + result.title : ""}`
            : name === "recall_history"
              ? `recall_history · ${result?.matches?.length || 0} matches`
              : "queue_brain_maintenance · queued";
          return { output, summary, failed: false };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { output: `Error: ${msg}`, summary: `${name}: ${msg}`, failed: true };
        }
      },

      onTurnComplete: (/** @type {any} */ chat, /** @type {{compacted?: boolean}} */ info = {}) => {
        const st = this.active(chat);
        if (!st.enabled || st.readOnly) return;
        const b = this.brain();
        const ctx = this.projectContext(chat);
        const msgs = Array.isArray(chat?.messages) ? chat.messages : [];
        const userTurns = msgs.filter((m) => m.role === "user" && !m.meta?.resume && !m.meta?.auto).length;
        try {
          if (info.compacted) {
            b.queue.queueCompaction({ chatId: ctx.chatId, projectId: ctx.projectId, messages: msgs, compactionCount: chat?.compaction?.through || 1 });
          }
          b.queue.queueHistorySearch({ chatId: ctx.chatId, projectId: ctx.projectId, messages: msgs });
          b.queue.queueFifthTurn({ chatId: ctx.chatId, projectId: ctx.projectId, completedUserTurns: userTurns, messages: msgs });
        } catch { /* non-fatal queue trigger */ }
        this._revision++;
        this.panel.post?.();
        this.scheduleIdleReview();
      },
    };
  }

  /** Collect chats for `recall_history` (current chat + saved chats from store). @param {any} activeChat */
  _historyChats(activeChat) {
    const out = [];
    const seen = new Set();
    if (activeChat?.id) {
      seen.add(activeChat.id);
      out.push(activeChat);
    }
    const store = this.panel.store;
    if (store && typeof store.all === "function") {
      try {
        for (const summary of store.all().slice(0, 50)) {
          if (seen.has(summary.id)) continue;
          const loaded = typeof store.open === "function" ? store.open(summary.id) : null;
          if (loaded) { seen.add(summary.id); out.push(loaded); }
        }
      } catch { /* ignore unreadable store entries */ }
    }
    return out;
  }

  /** Allowed unbilled Assist models currently offered by the gateway. */
  assistCandidates() {
    const p = this.panel;
    const s = p.settings?.() || {};
    if (s.readOnly || p.modelsProblem || !Array.isArray(p.models)) return [];
    return p.models.map((/** @type {any} */ m) => m.id).filter((/** @type {string} */ id) =>
      laneOf(id, s) === "assist" && (!s.modelAllowed || s.modelAllowed(id)) && (!s.modelLocked || s.model === id)
    );
  }

  /** Schedule automatic single-flight unbilled Assist `IdleReview` when visible and idle. */
  scheduleIdleReview() {
    const s = this.panel.settings?.() || {};
    if (!this.enabled || s.readOnly || s.brainAutoReview === false || !this.hasEndpointConsent()) return;
    if (this._reviewing || this._idleTimer || this.panel.runs?.size) return;
    if (this.panel.view && this.panel.view.visible === false) return;
    const assists = this.assistCandidates();
    if (!assists.length) return;
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      this.runIdleReview().catch(() => {});
    }, IDLE_DELAY_MS);
  }

  /** Process one pending review item using an unbilled Assist model (`attempts < 2`). */
  async runIdleReview() {
    const s = this.panel.settings?.() || {};
    if (!this.enabled || s.readOnly || s.brainAutoReview === false || !this.hasEndpointConsent()) return false;
    if (this._reviewing || this.panel.runs?.size) return false;
    if (this.panel.view && this.panel.view.visible === false) return false;
    const assists = this.assistCandidates();
    if (!assists.length) return false;

    const model = assists[0];
    const b = this.brain();
    const grant = { grantId: `auto:${this.endpointHash}:${model}`, model, endpointHash: this.endpointHash };
    b.queue.setAssistGrant(grant);
    const item = b.queue.claimNextAssist(grant);
    if (!item) return false;

    this._reviewing = true;
    const controller = this._reviewAbort = new AbortController();
    const timer = setTimeout(() => controller.abort(), REVIEW_TIMEOUT_MS);
    try {
      const outcome = await this._executeReviewItem(item, { model, assist: true, signal: controller.signal });
      if (outcome.committed) this.flash("Reviewed");
      this._revision++;
      this.panel.post?.();
      return outcome.committed;
    } finally {
      clearTimeout(timer);
      if (this._reviewAbort === controller) this._reviewAbort = null;
      this._reviewing = false;
    }
  }

  /**
   * Manual `Start maintenance`: process up to 8 queued items.
   * Prefers an unbilled Assist model; if only a billed Tool model is available, requires single-use
   * confirmation token before running.
   */
  async startManualMaintenance() {
    if (!this.enabled) throw new Error("Turn on Automatic memory first.");
    if (this.readOnly) throw new Error("Brain maintenance is unavailable in read-only mode.");
    if (!(await this.ensureEndpointConsent(true))) throw new Error("Gateway confirmation is required.");

    const b = this.brain();
    const pending = b.queue.list({ status: "pending", limit: MAX_MANUAL_BATCH });
    if (!pending.length) return { processed: 0, committed: 0, skipped: 0, notice: "No queued maintenance items." };

    const assists = this.assistCandidates();
    let model = assists[0] || "";
    let assist = !!model;
    if (!model) {
      const s = this.panel.settings?.() || {};
      model = String(this.panel.chat?.model || s.model || "").trim();
      if (!model) throw new Error("Select a model in Connection settings first.");
      const ids = pending.map((p) => p.id);
      const { token } = b.queue.createApprovalToken(ids);
      const answer = await this.api.window.showWarningMessage(
        `Run Brain maintenance on ${model}?`,
        {
          modal: true,
          detail: `No unbilled Assist model is available. Running ${pending.length} queued maintenance item${pending.length === 1 ? "" : "s"} will use ${model} at ${originOf(this.endpoint)}, which may be billed.`,
        },
        "Run maintenance"
      );
      if (answer !== "Run maintenance" || !b.queue.consumeApprovalToken(token, ids)) {
        return { processed: 0, committed: 0, skipped: pending.length, notice: "Maintenance cancelled." };
      }
    }

    let processed = 0, committed = 0, skipped = 0;
    this._reviewing = true;
    const controller = this._reviewAbort = new AbortController();
    try {
      for (const item of pending) {
        if (controller.signal.aborted) break;
        processed++;
        const outcome = await this._executeReviewItem(item, { model, assist, signal: controller.signal });
        if (outcome.committed) committed++;
        else skipped++;
      }
    } finally {
      if (this._reviewAbort === controller) this._reviewAbort = null;
      this._reviewing = false;
    }
    if (committed) this.flash(`Maintained ${committed}`);
    this._revision++;
    this.panel.post?.();
    return {
      processed,
      committed,
      skipped,
      notice: `Maintenance finished: ${committed} updated, ${skipped} unchanged/skipped.`,
    };
  }

  /** Execute one queued review item against `model` with strict JSON validation and atomic commit reservation.
   * @param {Record<string, any>} item @param {{model: string, assist: boolean, signal: AbortSignal}} opts */
  async _executeReviewItem(item, { model, assist, signal }) {
    const b = this.brain();
    const activeCtx = this.projectContext(this.panel.chat);
    const chatMessages = item.chat_id && this.panel.chat?.id === item.chat_id
      ? (this.panel.chat.messages || [])
      : (this.panel.store?.open?.(item.chat_id)?.messages || []);
    const built = b.queue.buildEvidence(item, {
      messages: chatMessages,
      activeProjectId: activeCtx.projectId,
      wiki: b.wiki,
    });
    if (!built.eligible) {
      b.queue.stop(item.id);
      return { committed: false, reason: built.vetoReason };
    }
    const content = MAINTENANCE_PROMPT + "\n\nEvidence:\n" + JSON.stringify(built.evidence);
    let reply;
    try {
      reply = await this.panel.replyFor(null, {
        model,
        assist,
        stream: false,
        background: true,
        signal,
        messages: [{ role: "user", content }],
      });
    } catch (err) {
      b.queue.recordError(item.id, err instanceof Error ? err.message : String(err));
      return { committed: false, reason: "Model request failed." };
    }
    const parsed = parseProposal(reply?.content || "", {
      wiki: b.wiki,
      chatId: item.chat_id,
      projectId: item.project_id,
    });
    if (!parsed.ok) {
      b.queue.recordError(item.id, parsed.error || "Invalid proposal.");
      return { committed: false, reason: parsed.error };
    }
    if (!parsed.changes.length) {
      b.queue.finalizeCommit(item.id, "");
      return { committed: false, reason: "No changes needed." };
    }
    const edit = parsed.changes[0];
    const reserve = b.queue.reserveCommit(item.id, edit.id || "new", edit.revision || "");
    if (!reserve.reserved) return { committed: false, reason: reserve.reason };
    try {
      const saved = edit.action === "archive"
        ? b.wiki.archive(edit.id, edit.revision, { chatId: item.chat_id })
        : b.wiki.save({
          id: edit.id,
          expected: edit.revision,
          title: edit.title,
          body: edit.body,
          category: edit.category,
          summary: edit.summary,
          scope: edit.scope || item.scope,
          owner: item.scope === "global" ? "" : item.owner,
          chatId: item.chat_id,
          projectId: item.project_id,
        });
      b.queue.finalizeCommit(item.id, saved.revision);
      b.replay.evictPageEverywhere(saved.id);
      return { committed: true, revision: saved.revision };
    } catch (err) {
      b.queue.recordError(item.id, err instanceof Error ? err.message : String(err));
      return { committed: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Handle webview messages for Settings -> Memory (`type: "brainUI"`).
   * @param {any} message
   */
  async handleUI(message) {
    const reqId = message.reqId;
    const action = String(message.action || "overview");
    const post = (/** @type {any} */ payload) => {
      this.panel.view?.webview.postMessage({ type: "brainUI", reqId, action, ...payload });
    };
    try {
      const b = this.brain();
      const ctx = this.projectContext(this.panel.chat);
      const s = this.panel.settings?.() || {};

      if (action === "overview" || action === "list") {
        // Trigger local lint lazily when opening Brain view (only if writable & enabled)
        if (action === "overview" && this.enabled && !this.readOnly) {
          try { b.queue.queueLint(b.wiki, ctx); } catch { /* non-fatal */ }
        }
        const scopeFilter = String(message.scope || "all");
        const query = String(message.query || "").trim().toLowerCase();
        const all = b.wiki.pages({ allScopes: true });
        const pages = all
          .filter((p) => scopeFilter === "all" || p.scope === scopeFilter)
          .filter((p) => !query || `${p.title} ${p.category} ${p.summary} ${p.body}`.toLowerCase().includes(query))
          .sort((a, bPage) => (bPage.updated_at < a.updated_at ? -1 : bPage.updated_at > a.updated_at ? 1 : a.title.localeCompare(bPage.title)))
          .map((p) => {
            const links = resolveLinks(all, p, ctx);
            return {
              id: p.id,
              revision: p.revision,
              title: p.title,
              category: p.category,
              scope: p.scope,
              owner: p.owner,
              summary: p.summary,
              updated_at: p.updated_at,
              missingCount: links.missing.length,
            };
          });
        const pendingCount = b.queue.list({ status: "pending", limit: 100 }).length;
        const alloyDetected = b.wiki._managed(false) !== null;
        post({
          ok: true,
          folder: this.brainFolder,
          isDefaultFolder: !String(s.brainFolder || "").trim(),
          alloyDetected,
          enabled: this.enabled,
          readOnly: this.readOnly,
          consented: this.hasEndpointConsent(),
          origin: originOf(this.endpoint),
          pendingCount,
          issuesCount: b.wiki.issues.size,
          legacy: this.legacyStatus(),
          projectTitle: ctx.projectTitle,
          hasProject: !!ctx.projectId,
          pages,
        });
        return;
      }

      if (action === "consent") {
        const granted = await this.ensureEndpointConsent(true);
        this.panel.post?.();
        post({ ok: true, consented: granted, notice: granted ? `Confirmed gateway ${originOf(this.endpoint)}.` : "Gateway not confirmed." });
        return;
      }

      if (action === "read") {
        const page = b.wiki.read(String(message.id || ""), { allScopes: true, withCurrent: true, chatId: ctx.chatId, projectId: ctx.projectId });
        if (!page) { post({ ok: false, error: "Page not found." }); return; }
        post({
          ok: true,
          page: {
            id: page.id,
            revision: page.revision,
            title: page.title,
            category: page.category,
            scope: page.scope,
            owner: page.owner,
            summary: page.summary,
            updated_at: page.updated_at,
            body: page.body,
            links: page.links || [],
            missing: page.missing || [],
            backlinks: page.backlinks || [],
          },
        });
        return;
      }

      if (action === "save") {
        if (this.readOnly) { post({ ok: false, error: "Brain is read-only." }); return; }
        const scope = message.scope || (ctx.projectId ? "project" : "global");
        const saved = b.wiki.save({
          id: message.id || undefined,
          expected: message.revision || undefined,
          title: message.title,
          body: message.body,
          category: message.category,
          summary: message.summary,
          scope,
          owner: scope === "project" ? ctx.projectId : scope === "chat" ? ctx.chatId : "",
          owner_title: scope === "project" ? ctx.projectTitle : "",
          chatId: ctx.chatId,
          projectId: ctx.projectId,
        });
        b.replay.evictPageEverywhere(saved.id);
        this.flash("Saved");
        post({ ok: true, page: saved, notice: `Saved "${saved.title}".` });
        return;
      }

      if (action === "archive") {
        if (this.readOnly) { post({ ok: false, error: "Brain is read-only." }); return; }
        const archived = b.wiki.archive(String(message.id || ""), String(message.revision || ""), { chatId: ctx.chatId });
        b.replay.evictPageEverywhere(archived.id);
        this.flash("Archived");
        post({ ok: true, notice: `Archived "${archived.title}".` });
        return;
      }

      if (action === "timeline") {
        const items = b.wiki.history({ allScopes: true }).slice(0, 100).map((r) => ({
          id: r.id,
          revision: r.revision,
          current_revision: r.current_revision,
          title: r.title,
          scope: r.scope,
          action: r.action,
          summary: r.summary,
          updated_at: r.updated_at,
          quarantined: !!r.quarantined,
          isConflict: !!r.is_conflict || String(r.action || "").startsWith("Conflict"),
        }));
        post({ ok: true, timeline: items, issues: [...b.wiki.issues.entries()] });
        return;
      }

      if (action === "restore") {
        if (this.readOnly) { post({ ok: false, error: "Brain is read-only." }); return; }
        const restored = b.wiki.restore(String(message.id || ""), String(message.revision || ""), {
          expected: message.expected ? String(message.expected) : undefined,
        });
        b.replay.evictPageEverywhere(restored.id);
        this.flash("Restored");
        post({ ok: true, page: restored, notice: `Restored "${restored.title}".` });
        return;
      }

      if (action === "maintenance") {
        const items = b.queue.list({ status: "pending", limit: 50 }).map((r) => ({
          id: r.id,
          kind: r.kind,
          scope: r.scope,
          reason: r.reason,
          attempts: r.attempts,
          created_at: r.created_at,
        }));
        post({ ok: true, items, reviewing: this._reviewing });
        return;
      }

      if (action === "queueChat") {
        if (this.readOnly) { post({ ok: false, error: "Brain is read-only." }); return; }
        const res = b.queue.queueManual({
          chatId: ctx.chatId,
          projectId: ctx.projectId,
          reason: String(message.reason || "Review current chat for durable knowledge."),
          messages: this.panel.chat?.messages || [],
        });
        this._revision++;
        this.panel.post?.();
        post({ ok: true, queued: res.queued, notice: res.queued ? "Queued current chat for Brain maintenance." : "This chat is already queued." });
        return;
      }

      if (action === "startMaintenance") {
        const res = await this.startManualMaintenance();
        post({ ok: true, ...res });
        return;
      }

      if (action === "rebuildCatalogs") {
        if (this.readOnly) { post({ ok: false, error: "Brain is read-only." }); return; }
        b.wiki.rebuild();
        post({ ok: true, notice: "Rebuilt Brain index.md and log.md." });
        return;
      }

      if (action === "embedNow") {
        if (!this.canEmbed()) {
          post({ ok: false, error: "Enable Meaning search first and configure an Embeddings model in Docs / RAG." });
          return;
        }
        const pages = b.wiki.pages({ allScopes: true });
        const stats = await b.vectors.embedNow(pages, (texts) => this._embedTexts(texts));
        post({ ok: true, stats, notice: `Embedded ${stats.embedded} new section(s) (${stats.totalSections} total, ${stats.pruned} pruned).` });
        return;
      }

      if (action === "importLegacyPersonal") {
        if (this.readOnly) { post({ ok: false, error: "Brain is read-only." }); return; }
        const legacyPath = path.join(this.storageDir, "knowledge.sqlite");
        const res = importLegacyPersonalToWiki(legacyPath, b.wiki);
        this.flash("Imported");
        post({
          ok: true,
          imported: res.imported,
          pageId: res.page?.id || "",
          notice: res.imported
            ? `Imported ${res.imported} personal preference(s) into "${res.page.title}". Legacy knowledge.sqlite was left untouched.`
            : "No legacy personal memories found to import.",
        });
        return;
      }

      if (action === "exportLegacy") {
        const legacyPath = path.join(this.storageDir, "knowledge.sqlite");
        const exported = exportLegacyKnowledge(legacyPath);
        const target = await this.api.window.showSaveDialog({
          title: "Export legacy Solder notes and memories",
          defaultUri: this.api.Uri.file(path.join(this.storageDir, "legacy-memory-export.md")),
          filters: { Markdown: ["md"], JSON: ["json"] },
        });
        if (!target) { post({ ok: true, notice: "Export cancelled." }); return; }
        const fsPath = target.fsPath;
        if (fsPath.toLowerCase().endsWith(".json")) {
          fs.writeFileSync(fsPath, JSON.stringify(exported, null, 2) + "\n", "utf8");
        } else {
          const lines = ["# Legacy Solder Notes & Memories", ""];
          if (exported.personal.length) {
            lines.push("## Personal Memories", "");
            for (const p of exported.personal) lines.push(`- **${p.topic || "preference"}**: ${p.text}`);
            lines.push("");
          }
          if (exported.project.length) {
            lines.push("## Project Memories", "");
            for (const p of exported.project) lines.push(`- **${p.topic || "memory"}** (${p.kind}): ${p.text}`);
            lines.push("");
          }
          if (exported.notes.length) {
            lines.push("## Private Notes", "");
            for (const n of exported.notes) lines.push(`- **${n.kind}**: ${n.text}`);
            lines.push("");
          }
          fs.writeFileSync(fsPath, lines.join("\n"), "utf8");
        }
        post({ ok: true, notice: `Exported to ${path.basename(fsPath)}. Legacy knowledge.sqlite was left untouched.` });
        return;
      }

      if (action === "dismissLegacy") {
        const state = loadLocalState(this.storageDir);
        state.legacyDismissed = true;
        saveLocalState(this.storageDir, state);
        post({ ok: true, legacy: { show: false, notes: 0, personal: 0, project: 0 } });
        return;
      }

      post({ ok: false, error: `Unknown Brain action: ${action}` });
    } catch (err) {
      post({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

module.exports = {
  BrainService,
  RECALLED_CHANGED_ERROR,
  MAINTENANCE_PROMPT,
  loadLocalState,
  saveLocalState,
};
