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
const crypto = require("node:crypto");
const { Brain, exportLegacyKnowledge, importLegacyPersonalToWiki } = require("./brain.js");
const { digest, resolveLinks } = require("./brain-wiki.js");
const { formatEvidence } = require("./brain-recall.js");
const { parseProposal, verifyAnchors, MAX_MANUAL_BATCH } = require("./brain-queue.js");
const { deterministicProjectId } = require("./projects.js");
const { laneOf } = require("./lanes.js");

const MAX_UI_EXCERPTS = 256;

/** @param {string} a @param {string} b */
function pathsOverlap(a, b) {
  const pa = path.resolve(a).replace(/[\\/]+$/, "").toLowerCase();
  const pb = path.resolve(b).replace(/[\\/]+$/, "").toLowerCase();
  if (pa === pb) return true;
  const sep = path.sep.toLowerCase();
  return pa.startsWith(pb + sep) || pb.startsWith(pa + sep);
}

/**
 * Reject selecting a custom `brainFolder` that equals, contains, or lies inside `<globalStorage>`
 * (unless it is the exact default `<globalStorage>/brain` path).
 * @param {string} candidate @param {string} storageDir
 */
function validateBrainFolderOverlap(candidate, storageDir) {
  const full = path.resolve(String(candidate || "").trim());
  const storage = path.resolve(String(storageDir || "").trim());
  const defaultBrain = path.join(storage, "brain").toLowerCase();
  if (full.toLowerCase() === defaultBrain) return;
  if (pathsOverlap(full, storage)) {
    throw new Error("Brain folder cannot be the same as, inside, or a parent of Solder's local storage folder.");
  }
}

/** Best-effort async realpath resolution (walks up past ENOENT; falls back to path.resolve on SMB/permission errors).
 * @param {string} target */
async function resolveBestEffortAsync(target) {
  const full = path.resolve(String(target || "").trim());
  /** @type {string[]} */
  const tail = [];
  let cur = full;
  for (;;) {
    try {
      const real = await fs.promises.realpath(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== "ENOENT") return full;
      const parent = path.dirname(cur);
      if (parent === cur) return full;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** Async overlap validation catching local NTFS junctions / symlinks pointing to or inside `<globalStorage>`,
 * while never blocking mapped drives or UNC shares whose `realpath` is unavailable.
 * @param {string} candidate @param {string} storageDir */
async function validateBrainFolderOverlapAsync(candidate, storageDir) {
  validateBrainFolderOverlap(candidate, storageDir);
  const [realCandidate, realStorage] = await Promise.all([
    resolveBestEffortAsync(candidate),
    resolveBestEffortAsync(storageDir),
  ]);
  validateBrainFolderOverlap(realCandidate, realStorage);
}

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
    this._generation = 1;
    this._reviewing = false;
    /** Unique owner tag for cross-window atomic review_claim leases. */
    this._claimOwner = `win:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;
    /** @type {AbortController | null} */
    this._reviewAbort = null;
    /** @type {AbortController | null} */
    this._embedAbort = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._idleTimer = null;
    /** @type {Map<string, any[]>} In-flight current-turn recalled rows by chatId */
    this._turnRows = new Map();
    /** @type {Map<string, Map<string, [string, string]>>} In-flight current-turn versions by chatId */
    this._turnVersions = new Map();
    /** @type {Set<string>} Chats starting a new turn whose earlier replay groups should be pre-validated */
    this._freshTurn = new Set();
    /** @type {Map<string, string>} Strictly transient UI chip excerpts (never persisted to chat JSON/forks) */
    this._uiExcerpts = new Map();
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
    const configured = String(s.brainFolder || "").trim();
    const folder = this.brainFolder;
    const requireExistingRoot = !!configured;
    validateBrainFolderOverlap(folder, this.storageDir);
    const ep = String(s.endpoint || "").trim();
    const embedModel = String(s.embeddingModel || "").trim();
    const floor = Number(s.meaningFloor || 0);
    const ro = s.readOnly !== false;
    const key = JSON.stringify([folder, requireExistingRoot, ep, embedModel, floor, ro]);
    if (!this._brain || this._brainKey !== key) {
      const prev = this._brain;
      this._brain = new Brain({
        brainFolder: folder,
        localStorage: this.storageDir,
        writable: !ro,
        readOnly: ro,
        requireExistingRoot,
        endpoint: ep,
        embedModel,
        meaningFloor: floor,
      });
      this._brainKey = key;
      if (prev) {
        prev.replay.bumpGeneration();
        this._generation++;
      }
    }
    return this._brain;
  }

  /** Reset in-memory replay and cancel pending idle review / embedding when settings/route/policy change. */
  reset() {
    this.cancelReview();
    if (this._embedAbort) { this._embedAbort.abort(); this._embedAbort = null; }
    this._brain?.replay.bumpGeneration();
    this._brain = null;
    this._brainKey = "";
    this._turnRows.clear();
    this._turnVersions.clear();
    this._freshTurn.clear();
    this._generation++;
    this._revision++;
  }

  /** Clear saved endpoint & embedding consent (called by `forgetGrants`). */
  clearConsent() {
    const state = loadLocalState(this.storageDir);
    if (state.consentedEndpointHash || state.embedConsentedHash) {
      state.consentedEndpointHash = "";
      state.embedConsentedHash = "";
      saveLocalState(this.storageDir, state);
    }
    this.reset();
  }

  cancelReview() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    if (this._reviewAbort) { this._reviewAbort.abort(); this._reviewAbort = null; }
  }

  /** Called after an active chat run leaves `panel.runs` so deferred idle review arms cleanly. */
  onRunFinished() {
    this.scheduleIdleReview();
  }

  /** Clear replay cache for one chat (on edit, delete, fork, model switch). @param {string} chatId */
  clearChat(chatId) {
    if (!chatId) return;
    this._brain?.replay.clearChat(chatId);
    this._turnRows.delete(chatId);
    this._turnVersions.delete(chatId);
    this._freshTurn.delete(chatId);
  }

  /**
   * Logical project metadata for a chat strictly from local `projects.json` metadata.
   * Performs ZERO workspace filesystem I/O and never writes on inspection.
   * @param {any} chat
   */
  projectContext(chat) {
    const chatId = String(chat?.id || "");
    const folder = typeof chat?.project === "string" ? chat.project.trim() : "";
    if (!folder) return { chatId, projectId: "", projectTitle: "" };
    const fromList = typeof this.panel.projects?.identity === "function"
      ? this.panel.projects.identity(folder)
      : null;
    if (fromList) {
      return { chatId, projectId: fromList.id, projectTitle: fromList.title };
    }
    const full = path.resolve(folder);
    return {
      chatId,
      projectId: deterministicProjectId(full),
      projectTitle: path.basename(full) || "Project",
    };
  }

  /** Store a transient UI excerpt in memory (never written to chat JSON or forks). */
  _rememberUiExcerpt(/** @type {string} */ chatId, /** @type {number} */ turnIndex, /** @type {string} */ pageId, /** @type {string} */ excerpt) {
    const key = `${chatId}\0${turnIndex}\0${pageId}`;
    if (this._uiExcerpts.size >= MAX_UI_EXCERPTS) {
      const oldest = this._uiExcerpts.keys().next().value;
      if (oldest !== undefined) this._uiExcerpts.delete(oldest);
    }
    this._uiExcerpts.set(key, excerpt);
  }

  /** Attach strictly transient in-memory excerpts to a persisted `meta.brainRecall` receipt for live UI chips.
   * @param {string} chatId @param {number} turnIndex @param {any} receipt */
  enrichRecallReceipt(chatId, turnIndex, receipt) {
    if (!receipt || !Array.isArray(receipt.pages)) return receipt;
    return {
      pages: receipt.pages.map((/** @type {any} */ p) => {
        const excerpt = this._uiExcerpts.get(`${chatId}\0${turnIndex}\0${p.id}`);
        return excerpt ? { ...p, excerpt } : { id: p.id, title: p.title, scope: p.scope, reason: p.reason };
      }),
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
    validateBrainFolderOverlap(this.brainFolder, this.storageDir);
    const state = loadLocalState(this.storageDir);
    state.consentedEndpointHash = digest(endpoint);
    saveLocalState(this.storageDir, state);
    this._generation++;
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
    validateBrainFolderOverlap(this.brainFolder, this.storageDir);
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
    validateBrainFolderOverlap(this.brainFolder, this.storageDir);
    state.embedConsentedHash = grantHash;
    saveLocalState(this.storageDir, state);
    this._generation++;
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

  /**
   * Create a pinned batch embedder bound to the approved `(client, endpoint, model, generation)`.
   * Re-checks consent, endpoint, model, generation, and abort signal BEFORE EVERY batch so revoking
   * meaning search or switching gateways mid-run never sends remaining batches to a new destination.
   * @param {AbortSignal} [signal]
   */
  _createPinnedEmbedder(signal) {
    const s = this.panel.settings?.() || {};
    const pinnedModel = String(s.embeddingModel || "").trim();
    const pinnedEndpoint = this.endpoint;
    const pinnedGen = this._generation;
    const pinnedClient = this.panel.client?.();
    if (!pinnedModel) throw new Error("Choose an embeddings model in Settings -> Docs / RAG.");
    const assertPinned = () => {
      if (signal?.aborted) throw new Error("Brain embedding cancelled.");
      const cur = this.panel.settings?.() || {};
      if (!this.canEmbed() || this._generation !== pinnedGen || this.endpoint !== pinnedEndpoint
          || String(cur.embeddingModel || "").trim() !== pinnedModel) {
        throw new Error("Brain meaning search was revoked or changed.");
      }
      if (pinnedClient && this.panel.client && this.panel.client() !== pinnedClient) {
        throw new Error("Gateway connection changed during Brain embedding.");
      }
    };
    assertPinned();
    return async (/** @type {string[]} */ texts) => {
      assertPinned();
      const tools = this.panel.tools;
      let settle = null;
      const estimate = Math.max(1, Math.ceil(texts.reduce((n, t) => n + String(t || "").length, 0) / 4));
      if (tools && typeof tools.embedBudget === "function" && typeof tools.embedFree === "function") {
        let locked = false;
        try { locked = require("./config.js").policy.locked("embedDailyBudget"); } catch { locked = false; }
        const budget = tools.embedFree() && !locked ? null : tools.embedBudget();
        if (budget && typeof budget.reserveSearch === "function") {
          settle = budget.reserveSearch(tools.embedBudgetSetting(), estimate, locked);
          if (!settle) throw new Error("Not enough daily embedding budget left. Raise Daily budget in Settings -> Docs / RAG.");
        }
      }
      let used = 0;
      try {
        assertPinned();
        let res;
        if (pinnedClient && typeof pinnedClient.embed === "function") {
          res = await pinnedClient.embed({ model: pinnedModel, input: texts, signal, once: true });
          if (res?.credits && this.panel._client === pinnedClient) {
            this.panel.credits = res.credits;
            this.panel.updateStatusBar?.();
          }
        } else if (tools && typeof tools.embedder === "function") {
          res = await tools.embedder(pinnedModel, texts, signal, true);
        } else {
          throw new Error("Embeddings client is unavailable.");
        }
        const tokens = Number(res?.tokens);
        used = Number.isSafeInteger(tokens) && tokens > 0 ? tokens : estimate;
        assertPinned();
        return Array.isArray(res) ? res : (res?.vectors || res?.embeddings || []);
      } catch (err) {
        const billed = Number(/** @type {any} */ (err)?.tokens);
        if (Number.isSafeInteger(billed) && billed > 0) used = billed;
        throw err;
      } finally {
        settle?.(used);
      }
    };
  }

  /** Embed a batch of strings through Solder's gateway client with shared embedding budget accounting.
   * @param {string[]} texts @param {AbortSignal} [signal] */
  async _embedTexts(texts, signal) {
    const pinned = this._createPinnedEmbedder(signal);
    return pinned(texts);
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

  /** Active Brain capabilities for a chat/turn. @param {any} chat @param {{readOnlyTurn?: boolean}} [opts] */
  active(chat, opts = {}) {
    const s = this.panel.settings?.() || {};
    if (!this.enabled || !this.endpoint || !this.hasEndpointConsent()) {
      return { enabled: false, readOnly: true, recallEnabled: false, mode: "off", accessKey: "", generation: this._generation, brainIntro: "", pcNote: "" };
    }
    const ro = s.readOnly !== false || !!opts.readOnlyTurn;
    const b = this.brain();
    const ctx = this.projectContext(chat);
    const modelId = String(chat?.model || s.model || "");
    return {
      enabled: true,
      readOnly: ro,
      recallEnabled: s.brainRecall !== false,
      mode: ro ? "read" : "write",
      generation: this._generation,
      accessKey: `${this.brainFolder}\0${this.endpointHash}\0${modelId}\0${ro ? "r" : "w"}\0${ctx.projectId}\0${this.canEmbed() ? s.embeddingModel : ""}`,
      brainIntro: b.introduction({ readOnly: ro }),
      pcNote: b.pcContext(),
    };
  }

  /** Return Engine-ready host adapter for Brain tools, recall, replay, revalidation, and triggers. */
  engineAdapter() {
    return {
      active: (/** @type {any} */ chat, /** @type {{readOnlyTurn?: boolean}} */ opts = {}) => this.active(chat, opts),

      toolDefinitions: (/** @type {any} */ chat, /** @type {{readOnlyTurn?: boolean}} */ opts = {}) => {
        const st = this.active(chat, opts);
        return st.enabled ? this.brain().toolDefinitions({ readOnly: st.readOnly }) : [];
      },

      recall: async (/** @type {any} */ chat, /** @type {number} */ turnIndex, /** @type {string} */ text, /** @type {{readOnlyTurn?: boolean, signal?: AbortSignal}} */ opts = {}) => {
        const st = this.active(chat, opts);
        if (!st.enabled || !st.recallEnabled) return null;
        const startGen = this._generation;
        const signal = opts.signal;
        const b = this.brain();
        const ctx = this.projectContext(chat);
        // Optional query embedding: pass turn's AbortSignal and fall back cleanly to lexical/FTS5 on budget/transport failure.
        let embedQuery;
        if (this.canEmbed()) {
          try {
            const pinned = this._createPinnedEmbedder(signal);
            embedQuery = async (/** @type {string} */ q) => {
              try { return (await pinned([q]))[0]; } catch { return null; }
            };
          } catch {
            embedQuery = undefined;
          }
        }
        let res;
        try {
          res = await b.recall(text, ctx, { embedQuery });
        } catch (err) {
          if (signal?.aborted) throw err;
          this._turnRows.delete(chat.id);
          this._turnVersions.delete(chat.id);
          this._freshTurn.add(chat.id);
          const msg = err instanceof Error ? err.message : String(err);
          this.panel.log?.write?.(`Brain recall skipped (storage unavailable): ${msg}`);
          this.flash("Brain offline");
          return null;
        }
        // Re-verify generation, recall toggle, and abort AFTER awaiting so revoked/reset mid-flight recall is dropped.
        const after = this.active(chat, opts);
        if (signal?.aborted || this._generation !== startGen || !after.enabled || !after.recallEnabled) {
          this._turnRows.delete(chat.id);
          this._turnVersions.delete(chat.id);
          return null;
        }
        this._turnRows.set(chat.id, res.rows);
        this._turnVersions.set(chat.id, res.versions);
        this._freshTurn.add(chat.id);
        if (res.rows.length) {
          for (const r of res.rows) {
            this._rememberUiExcerpt(chat.id, turnIndex, r.id, r.excerpt);
          }
          this.flash(`Recalled ${res.rows.length}`);
        }
        return {
          rows: res.rows,
          versions: res.versions,
          // Never persist literal recalled excerpts in chat JSON / forks; UI chips enrich transiently in memory.
          receipt: res.rows.length ? {
            pages: res.rows.map((r) => ({
              id: r.id,
              title: r.title,
              scope: r.scope,
              reason: r.reason,
            })),
          } : null,
        };
      },

      applyToolReplay: (/** @type {any} */ chat, /** @type {any[]} */ cleanMessages, /** @type {number} */ currentTurnIndex, /** @type {{readOnlyTurn?: boolean}} */ opts = {}) => {
        const st = this.active(chat, opts);
        if (!st.enabled) {
          return {
            messages: cleanMessages,
            injectedTurns: [],
            bytesUsed: 0,
            snapshot: { generation: this._generation, accessKey: "", readOnly: true, readOnlyTurn: !!opts.readOnlyTurn, chatId: String(chat?.id || ""), projectId: "", versions: new Map(), recallUsed: false, brainEnabled: false },
          };
        }
        const b = this.brain();
        const ctx = this.projectContext(chat);
        const rows = this._turnRows.get(chat.id) || [];
        const versions = this._turnVersions.get(chat.id);
        const compaction = chat?.compaction?.through || 0;
        // On a new user turn (even with 0 new hits or offline storage), evict any externally edited/archived/unavailable
        // earlier replay groups BEFORE assembling the outbound request (0 FS calls when no earlier groups exist).
        if (this._freshTurn.has(chat.id)) {
          this._freshTurn.delete(chat.id);
          try {
            b.revalidateReplay(chat.id, ctx);
          } catch {
            b.replay.clearChat(chat.id);
          }
        }
        const res = b.replay.applyToolReplay(chat.id, cleanMessages, currentTurnIndex, rows, {
          accessKey: st.accessKey,
          compaction,
          newVersions: versions,
        });
        // Clear pending newRows after recording them on currentTurnIndex; subsequent steps in the same turn
        // replay currentTurnIndex's recorded group automatically via BrainReplay.applyToolReplay().
        if (rows.length) {
          this._turnRows.delete(chat.id);
          this._turnVersions.delete(chat.id);
        }
        const snapVersions = new Map(res.versions || []);
        return {
          ...res,
          snapshot: {
            generation: this._generation,
            accessKey: st.accessKey,
            readOnly: st.readOnly,
            readOnlyTurn: !!opts.readOnlyTurn,
            chatId: ctx.chatId,
            projectId: ctx.projectId,
            versions: snapVersions,
            recallUsed: snapVersions.size > 0,
            brainEnabled: true,
          },
        };
      },

      prepareAssistEvidence: (/** @type {any} */ chat, /** @type {boolean} */ stateful, /** @type {{readOnlyTurn?: boolean, sessionKey?: string}} */ opts = {}) => {
        const st = this.active(chat, opts);
        const ctx = this.projectContext(chat);
        if (!st.enabled) {
          return {
            suffix: "",
            rows: [],
            snapshot: { generation: this._generation, accessKey: "", readOnly: true, readOnlyTurn: !!opts.readOnlyTurn, chatId: ctx.chatId, projectId: ctx.projectId, versions: new Map(), recallUsed: false, brainEnabled: false },
          };
        }
        const rows = this._turnRows.get(chat.id) || [];
        const versions = this._turnVersions.get(chat.id);
        const b = this.brain();
        const compaction = chat?.compaction?.through || 0;
        const meta = { accessKey: st.accessKey, compaction };
        if (stateful && opts.sessionKey !== undefined) {
          b.replay.syncAssistSession(chat.id, opts.sessionKey, meta);
        } else if (!stateful) {
          b.replay.clearAssistHeld(chat.id);
        }
        const chosen = rows.length
          ? (stateful ? b.replay.selectAssistRows(chat.id, rows, meta) : rows)
          : [];
        /** @type {Map<string, [string, string]>} */
        const snapVersions = new Map();
        if (versions) {
          for (const r of chosen) {
            const v = versions.get(r.id);
            if (v) snapVersions.set(r.id, v);
          }
        }
        return {
          suffix: chosen.length ? formatEvidence(chosen) : "",
          rows: chosen,
          snapshot: {
            generation: this._generation,
            accessKey: st.accessKey,
            readOnly: st.readOnly,
            readOnlyTurn: !!opts.readOnlyTurn,
            chatId: ctx.chatId,
            projectId: ctx.projectId,
            compaction,
            versions: snapVersions,
            recallUsed: snapVersions.size > 0,
            brainEnabled: true,
          },
        };
      },

      commitAssistEvidence: (/** @type {any} */ chat, /** @type {any[]} */ rows, /** @type {any} */ snapshot, /** @type {string} */ sessionKey = "") => {
        if (!chat?.id) return;
        const b = this._brain;
        if (b && snapshot?.brainEnabled) {
          const meta = { accessKey: snapshot.accessKey, compaction: snapshot.compaction || 0 };
          // Bind held set to the active Assist session (clears held on 502 rollover / new session before seeding).
          b.replay.syncAssistSession(chat.id, sessionKey, meta);
          if (Array.isArray(rows) && rows.length) {
            b.replay.markAssistHeld(chat.id, rows, meta);
            if (snapshot.versions?.size) {
              b.replay.record(chat.id, Math.max(0, (chat.messages?.length || 1) - 1), rows, snapshot.versions, meta);
            }
          }
        }
        this._turnRows.delete(chat.id);
        this._turnVersions.delete(chat.id);
      },

      clearAssistHeld: (/** @type {any} */ chat) => {
        if (!chat?.id) return;
        this._brain?.replay.clearAssistHeld(chat.id);
      },

      // Backward-compatible shorthand for unit tests
      assistEvidence: (/** @type {any} */ chat, /** @type {boolean} */ stateful) => {
        const prepared = this.engineAdapter().prepareAssistEvidence(chat, stateful);
        if (prepared.rows.length) this.engineAdapter().commitAssistEvidence(chat, prepared.rows, prepared.snapshot, "default");
        return prepared.suffix;
      },

      revalidate: (/** @type {any} */ chat, /** @type {any} */ snapshot = null) => {
        if (snapshot) {
          if (!snapshot.brainEnabled && !snapshot.recallUsed) return;
          if (snapshot.generation !== this._generation) {
            this._brain?.replay.clearChat(chat.id);
            throw new Error(RECALLED_CHANGED_ERROR);
          }
          const st = this.active(chat, { readOnlyTurn: snapshot.readOnlyTurn });
          if (!st.enabled || st.accessKey !== snapshot.accessKey || st.readOnly !== snapshot.readOnly) {
            this._brain?.replay.clearChat(chat.id);
            throw new Error(RECALLED_CHANGED_ERROR);
          }
          if (snapshot.versions && snapshot.versions.size > 0) {
            const b = this.brain();
            const check = b.checkVersions(snapshot.versions, { chatId: snapshot.chatId, projectId: snapshot.projectId });
            if (!check.ok) {
              // Evict mismatched pages immediately so the user's very next "Send again" succeeds cleanly.
              b.evictFromReplay(chat.id, check.changedIds);
              throw new Error(RECALLED_CHANGED_ERROR);
            }
          }
          return;
        }
        const st = this.active(chat);
        if (!st.enabled) return;
        const ctx = this.projectContext(chat);
        const check = this.brain().revalidateReplay(chat.id, ctx);
        if (check.changed) {
          throw new Error(RECALLED_CHANGED_ERROR);
        }
      },

      runTool: async (/** @type {any} */ chat, /** @type {string} */ name, /** @type {any} */ args, /** @type {AbortSignal} */ signal, /** @type {{readOnlyTurn?: boolean}} */ opts = {}) => {
        const st = this.active(chat, opts);
        if (!st.enabled) {
          return { output: "Brain is not enabled in this chat.", summary: `${name}: unavailable`, failed: true };
        }
        const b = this.brain();
        const ctx = this.projectContext(chat);
        const embedQuery = this.canEmbed()
          ? async (/** @type {string} */ q) => (await this._embedTexts([q], signal))[0]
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

      onTurnComplete: (/** @type {any} */ chat, /** @type {{compacted?: boolean, readOnlyTurn?: boolean}} */ info = {}) => {
        const st = this.active(chat, { readOnlyTurn: info.readOnlyTurn });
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

  /** Load a persisted chat by ID from `panel.store` (`store.load` with `store.open` fallback for doubles). @param {string} id */
  _loadChatFromStore(id) {
    const store = this.panel.store;
    if (!store || !id) return null;
    if (typeof store.load === "function") return store.load(id);
    if (typeof store.open === "function") return store.open(id);
    return null;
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
          const loaded = this._loadChatFromStore(summary.id);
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

  /** Process one pending auto-eligible review item using an unbilled Assist model (`attempts < 2`). */
  async runIdleReview() {
    const s = this.panel.settings?.() || {};
    if (!this.enabled || s.readOnly || s.brainAutoReview === false || !this.hasEndpointConsent()) return false;
    if (this._reviewing || this.panel.runs?.size) return false;
    if (this.panel.view && this.panel.view.visible === false) return false;
    const assists = this.assistCandidates();
    if (!assists.length) return false;

    const model = assists[0];
    const pinnedEndpoint = this.endpoint;
    const pinnedGen = this._generation;
    const b = this.brain();
    const grant = { grantId: `auto:${this.endpointHash}:${model}`, model, endpointHash: this.endpointHash };
    b.queue.setAssistGrant(grant);
    const item = b.queue.claimNextAssist(grant, this._claimOwner);
    if (!item) return false;

    this._reviewing = true;
    const controller = this._reviewAbort = new AbortController();
    const timer = setTimeout(() => controller.abort(), REVIEW_TIMEOUT_MS);
    try {
      const outcome = await this._executeReviewItem(item, {
        model,
        assist: true,
        signal: controller.signal,
        pinnedEndpoint,
        pinnedGeneration: pinnedGen,
        claimOwner: this._claimOwner,
      });
      if (outcome.committed) this.flash("Reviewed");
      this._revision++;
      this.panel.post?.();
      return outcome.committed;
    } finally {
      try { b.queue.releaseClaim(item.id, this._claimOwner); } catch { /* best effort */ }
      clearTimeout(timer);
      if (this._reviewAbort === controller) this._reviewAbort = null;
      this._reviewing = false;
    }
  }

  /**
   * Manual `Start maintenance`: process up to 8 queued items.
   * Prefers an unbilled Assist model; if only a billed Tool model is available, requires single-use
   * confirmation token bound to `(endpoint, model, itemIds, generation)`.
   */
  async startManualMaintenance() {
    if (!this.enabled) throw new Error("Turn on Automatic memory first.");
    if (this.readOnly) throw new Error("Brain maintenance is unavailable in read-only mode.");
    if (this._reviewing) throw new Error("Brain maintenance is already running.");
    if (!(await this.ensureEndpointConsent(true))) throw new Error("Gateway confirmation is required.");

    const pinnedEndpoint = this.endpoint;
    const pinnedGen = this._generation;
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
      const binding = { endpoint: pinnedEndpoint, model, generation: pinnedGen };
      const { token } = b.queue.createApprovalToken(ids, binding);
      const answer = await this.api.window.showWarningMessage(
        `Run Brain maintenance on ${model}?`,
        {
          modal: true,
          detail: `No unbilled Assist model is available. Running ${pending.length} queued maintenance item${pending.length === 1 ? "" : "s"} will use ${model} at ${originOf(pinnedEndpoint)}, which may be billed.`,
        },
        "Run maintenance"
      );
      const currentBinding = { endpoint: this.endpoint, model, generation: this._generation };
      if (answer !== "Run maintenance" || !this.enabled || this.readOnly || !this.hasEndpointConsent()
          || !b.queue.consumeApprovalToken(token, ids, currentBinding)) {
        return { processed: 0, committed: 0, skipped: pending.length, notice: "Maintenance cancelled." };
      }
    }

    if (this._reviewing) throw new Error("Brain maintenance is already running.");
    let processed = 0, committed = 0, skipped = 0;
    this._reviewing = true;
    const controller = this._reviewAbort = new AbortController();
    try {
      for (const item of pending) {
        if (controller.signal.aborted || this._generation !== pinnedGen || this.endpoint !== pinnedEndpoint || !this.enabled || this.readOnly || !this.hasEndpointConsent()) {
          break;
        }
        // Acquire/renew a fresh per-item claim lease immediately before dispatching this item
        // (prevents 5-minute TTL expiry on slow 8-item batches and skips items owned/finished by peer windows).
        if (!b.queue.renewClaim(item.id, this._claimOwner)) {
          skipped++;
          continue;
        }
        processed++;
        try {
          const outcome = await this._executeReviewItem(item, {
            model,
            assist,
            signal: controller.signal,
            pinnedEndpoint,
            pinnedGeneration: pinnedGen,
            claimOwner: this._claimOwner,
          });
          if (outcome.committed) committed++;
          else skipped++;
        } finally {
          try { b.queue.releaseClaim(item.id, this._claimOwner); } catch { /* best effort */ }
        }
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

  /** Execute one queued review item against `model` with strict JSON validation, endpoint/consent pinning,
   * active cross-window claim ownership verification, and atomic commit reservation inside the wiki write lock.
   * @param {Record<string, any>} item
   * @param {{model: string, assist: boolean, signal: AbortSignal, pinnedEndpoint: string, pinnedGeneration: number, claimOwner?: string}} opts */
  async _executeReviewItem(item, { model, assist, signal, pinnedEndpoint, pinnedGeneration, claimOwner = "" }) {
    const assertActive = () => {
      if (signal.aborted) throw new Error("Maintenance cancelled.");
      if (!this.enabled || this.readOnly) throw new Error("Brain is no longer writable.");
      if (this.endpoint !== pinnedEndpoint || !this.hasEndpointConsent()) throw new Error("Gateway endpoint or consent changed.");
      if (this._generation !== pinnedGeneration) throw new Error("Brain configuration changed during maintenance.");
    };
    try { assertActive(); } catch (err) {
      return { committed: false, reason: err instanceof Error ? err.message : String(err) };
    }

    const b = this.brain();
    const assertClaim = () => {
      if (claimOwner && !b.queue.hasActiveClaim(item.id, claimOwner)) {
        throw new Error("Review claim expired or was taken by another window.");
      }
    };
    const activeCtx = this.projectContext(this.panel.chat);
    const loadChatMessages = () => (item.chat_id && this.panel.chat?.id === item.chat_id
      ? (this.panel.chat.messages || [])
      : (this._loadChatFromStore(item.chat_id)?.messages || []));
    const assertAnchors = () => {
      if (item.scope !== "global" && item.kind !== "lint") {
        const anchors = b.queue.anchorsOf(item.id);
        if (anchors.length && !verifyAnchors(anchors, loadChatMessages())) {
          throw new Error("Chat messages changed since review anchors were frozen.");
        }
      }
    };
    const chatMessages = loadChatMessages();
    const isGlobalOrLint = item.scope === "global" || item.kind === "lint";
    // Route already-ineligible (cross-project fresh_only or stale-anchor) reviews straight to stop() without SMB I/O or retry loops.
    const initialAnchors = isGlobalOrLint ? [] : b.queue.anchorsOf(item.id);
    if ((item.fresh_only && activeCtx.projectId !== String(item.project_id || ""))
        || (initialAnchors.length && !verifyAnchors(initialAnchors, chatMessages))) {
      const veto = b.queue.buildEvidence(item, { messages: chatMessages, activeProjectId: activeCtx.projectId, pages: [], targetPage: null });
      if (!veto.eligible) {
        if (!claimOwner || b.queue.hasActiveClaim(item.id, claimOwner)) b.queue.stop(item.id);
        return { committed: false, reason: veto.vetoReason };
      }
    }
    /** @type {Record<string, any> | null | undefined} */
    let preloadedTarget;
    /** @type {Record<string, any>[] | undefined} */
    let preloadedPages;
    try {
      if (isGlobalOrLint) {
        preloadedTarget = item.target_page_id
          ? await b.wiki.readAsync(item.target_page_id, { allScopes: true })
          : null;
      } else {
        preloadedPages = await b.wiki.pagesAsync({ chatId: item.chat_id, projectId: item.project_id });
      }
      assertActive();
      assertClaim();
    } catch (err) {
      b.queue.recordError(item.id, err instanceof Error ? err.message : String(err));
      return { committed: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const built = b.queue.buildEvidence(item, {
      messages: loadChatMessages(),
      activeProjectId: activeCtx.projectId,
      ...(isGlobalOrLint ? { targetPage: preloadedTarget } : { pages: preloadedPages }),
    });
    if (!built.eligible) {
      if (!claimOwner || b.queue.hasActiveClaim(item.id, claimOwner)) b.queue.stop(item.id);
      return { committed: false, reason: built.vetoReason };
    }

    const content = MAINTENANCE_PROMPT + "\n\nEvidence:\n" + JSON.stringify(built.evidence);
    let reply;
    try {
      assertActive();
      assertAnchors();
      if (claimOwner && !b.queue.renewClaim(item.id, claimOwner)) {
        throw new Error("Review claim expired or was taken by another window.");
      }
      reply = await this.panel.replyFor(null, {
        model,
        assist,
        stream: false,
        background: true,
        signal,
        beforeSend: () => { assertActive(); assertAnchors(); assertClaim(); },
        beforeAttempt: () => { assertActive(); assertAnchors(); assertClaim(); },
        messages: [{ role: "user", content }],
      });
    } catch (err) {
      b.queue.recordError(item.id, err instanceof Error ? err.message : String(err));
      return { committed: false, reason: "Model request failed." };
    }

    try { assertActive(); assertAnchors(); assertClaim(); } catch (err) {
      return { committed: false, reason: err instanceof Error ? err.message : String(err) };
    }

    const rawProposal = reply?.content || "";
    const allowedScopes = new Set([item.scope]);
    let parsed = parseProposal(rawProposal, {
      chatId: item.chat_id,
      projectId: item.project_id,
      allowedScopes,
    });
    if (parsed.ok && parsed.changes.length === 1 && parsed.changes[0].id) {
      let liveTarget = null;
      try {
        liveTarget = await b.wiki.readAsync(parsed.changes[0].id, { chatId: item.chat_id, projectId: item.project_id });
        assertActive();
        assertAnchors();
        assertClaim();
      } catch (err) {
        b.queue.recordError(item.id, err instanceof Error ? err.message : String(err));
        return { committed: false, reason: err instanceof Error ? err.message : String(err) };
      }
      parsed = parseProposal(rawProposal, {
        targetPage: liveTarget,
        chatId: item.chat_id,
        projectId: item.project_id,
        allowedScopes,
      });
    }
    if (!parsed.ok) {
      b.queue.recordError(item.id, parsed.error || "Invalid proposal.");
      return { committed: false, reason: parsed.error };
    }
    if (!parsed.changes.length) {
      try { assertActive(); assertAnchors(); assertClaim(); } catch (err) {
        return { committed: false, reason: err instanceof Error ? err.message : String(err) };
      }
      b.queue.finalizeCommit(item.id, "");
      return { committed: false, reason: "No changes needed." };
    }
    const edit = parsed.changes[0];
    const resolvedScope = edit.scope || item.scope;
    if (resolvedScope !== item.scope) {
      b.queue.recordError(item.id, `Proposal scope ${resolvedScope} does not match review scope ${item.scope}.`);
      return { committed: false, reason: "Proposal scope mismatch." };
    }
    const resolvedOwner = resolvedScope === "global"
      ? ""
      : resolvedScope === "project"
        ? String(item.project_id || item.owner || "")
        : String(item.chat_id || item.owner || "");

    let reserved = false;
    let published = false;
    const onBeforeCommit = (/** @type {{pageId: string, expected: string, nextRevision: string}} */ info) => {
      // Re-verify active writable state, consent, generation, cancellation, anchors, and active claim ownership INSIDE the wiki write lock.
      assertActive();
      assertAnchors();
      assertClaim();
      const res = b.queue.reserveCommit(item.id, info?.pageId || edit.id || "new", info?.expected || edit.revision || "", info?.nextRevision || "");
      if (!res.reserved) throw new Error(res.reason || "Commit already reserved.");
      reserved = true;
    };
    const onAfterPublish = (/** @type {{page: Record<string, any>}} */ info) => {
      published = true;
      // Record published = 1 immediately so peer windows distinguish published vs in-flight reservations.
      try { b.queue.markPublished(item.id, info?.page?.revision || ""); } catch { /* on-disk file check reconciles if busy */ }
    };
    const onCommitError = () => {
      // NEVER release review_commit after the wiki revision has already been published on disk.
      if (reserved && !published) {
        try { b.queue.releaseCommit(item.id); } catch { /* ignore */ }
        reserved = false;
      }
    };

    try {
      const liveBrain = this.brain();
      const saved = edit.action === "archive"
        ? liveBrain.wiki.archive(edit.id, edit.revision, {
          chatId: item.chat_id,
          projectId: item.project_id,
          enforceScope: true,
          onBeforeCommit,
          onAfterPublish,
          onCommitError,
          signal,
        })
        : liveBrain.wiki.save({
          id: edit.id,
          expected: edit.revision,
          title: edit.title,
          body: edit.body,
          category: edit.category,
          summary: edit.summary,
          scope: resolvedScope,
          owner: resolvedOwner,
          chatId: item.chat_id,
          projectId: item.project_id,
          enforceScope: true,
          onBeforeCommit,
          onAfterPublish,
          onCommitError,
          signal,
        });
      liveBrain.replay.evictPageEverywhere(saved.id);
      try {
        b.queue.finalizeCommit(item.id, saved.revision);
      } catch {
        // Wiki revision is already published and review_commit remains intact; next claim/list reconciles it to done.
      }
      return { committed: true, revision: saved.revision };
    } catch (err) {
      if (!published) onCommitError();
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
      const ctx = this.projectContext(this.panel.chat);
      const s = this.panel.settings?.() || {};

      // When Automatic memory is Off, NEVER touch <brainFolder> or open brain-cache.sqlite on overview/list/timeline.
      if (!this.enabled && (action === "overview" || action === "list")) {
        post({
          ok: true,
          folder: this.brainFolder,
          isDefaultFolder: !String(s.brainFolder || "").trim(),
          alloyDetected: false,
          enabled: false,
          readOnly: this.readOnly,
          consented: this.hasEndpointConsent(),
          hasEndpoint: !!this.endpoint,
          origin: originOf(this.endpoint),
          pendingCount: 0,
          issuesCount: 0,
          legacy: this.legacyStatus(),
          projectTitle: ctx.projectTitle,
          hasProject: !!ctx.projectId,
          pages: [],
        });
        return;
      }
      if (!this.enabled && action === "timeline") {
        post({ ok: true, timeline: [], total: 0, start: 0, nextStart: null, issues: [] });
        return;
      }

      const b = this.brain();

      if (action === "overview" || action === "list") {
        const startFolder = this.brainFolder;
        const scopeFilter = String(message.scope || "all");
        const query = String(message.query || "").trim().toLowerCase();
        // Single async head-only concurrent scan (never blocks Extension Host and reuses local head cache).
        const { pages: all, alloyDetected } = await b.wiki.pagesWithMetaAsync({ allScopes: true });
        if (this.brainFolder !== startFolder) return;
        // Trigger local lint lazily using the already-loaded pages array (zero second scan!).
        if (action === "overview" && this.enabled && !this.readOnly) {
          try { b.queue.queueLint(all, ctx); } catch { /* non-fatal */ }
        }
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
        post({
          ok: true,
          folder: this.brainFolder,
          isDefaultFolder: !String(s.brainFolder || "").trim(),
          alloyDetected,
          enabled: this.enabled,
          readOnly: this.readOnly,
          consented: this.hasEndpointConsent(),
          hasEndpoint: !!this.endpoint,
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
        const startFolder = this.brainFolder;
        const page = await b.wiki.readAsync(String(message.id || ""), {
          revision: message.revision ? String(message.revision) : undefined,
          allScopes: true,
          withCurrent: true,
          chatId: ctx.chatId,
          projectId: ctx.projectId,
        });
        if (this.brainFolder !== startFolder) return;
        if (!page) { post({ ok: false, error: "Page not found." }); return; }
        post({
          ok: true,
          page: {
            id: page.id,
            revision: page.revision,
            current_revision: page.current_revision,
            isConflict: !!page.is_conflict,
            action: page.action,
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
        const startFolder = this.brainFolder;
        const start = Math.max(0, Number.isInteger(message.start) ? message.start : 0);
        const limit = Math.max(1, Math.min(200, Number.isInteger(message.limit) ? message.limit : 100));
        const all = await b.wiki.historyAsync({ allScopes: true });
        if (this.brainFolder !== startFolder) return;
        const items = all.slice(start, start + limit).map((r) => ({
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
        post({
          ok: true,
          timeline: items,
          total: all.length,
          start,
          nextStart: start + limit < all.length ? start + limit : null,
          issues: [...b.wiki.issues.entries()],
        });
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
        if (this._embedAbort) this._embedAbort.abort();
        const controller = this._embedAbort = new AbortController();
        try {
          const pinnedEmbed = this._createPinnedEmbedder(controller.signal);
          const pages = await b.wiki.pagesAsync({ allScopes: true });
          const stats = await b.vectors.embedNow(pages, pinnedEmbed, { signal: controller.signal });
          post({ ok: true, stats, notice: `Embedded ${stats.embedded} new section(s) (${stats.totalSections} total, ${stats.pruned} pruned).` });
        } finally {
          if (this._embedAbort === controller) this._embedAbort = null;
        }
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
  validateBrainFolderOverlap,
  validateBrainFolderOverlapAsync,
};
