// @ts-check
"use strict";
/**
 * Settings inside the side bar: the same settings the VS Code settings page holds (user scope), plus the
 * API key (secret storage) and the docs index's state, so the everyday ones are a click away.
 */
const vscode = require("vscode");
const { config: solderSettings, policy, embeddingAllowed, readOnly, automaticMemory, brainFolder, brainRecall, brainAutoReview, brainEmbed, notifyWhenAway, autoPreview, isConfigured, READ_ONLY_UNREAD } = require("./config.js");
const { GatewayClient } = require("./gateway.js");
const { MAX_SKILLS, offered: isOffered, offNames, switchedOn } = require("./skills.js");
const { laneOf } = require("./lanes.js");
const { EFFORT_LEVELS, effortOf, promptCachingOf, effectiveCacheDiscount, DEFAULT_COMPACT_AT_TOKENS, CACHED_COMPACT_AT_TOKENS, DEFAULT_MAX_ROUNDS, CACHED_MAX_ROUNDS } = require("./engine.js");
const { validScratchRoot } = require("./tools.js");
const path = require("node:path");

const UNREGISTERED_SETTING_RE = /not (?:a )?registered|unregistered|unknown configuration/i;

class SettingsScreen {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {import("./key.js").SavedKey} key your key, kept with the gateway it's for
   * @param {{models: () => {id: string, name: string}[], docs: () => any, refreshDocs: () => void, startEmbedding: () => void, stopEmbedding: () => void, raiseEmbedBudget: () => void,
   *          instructions: () => ({folder: string, name: string, found: string[]} | Promise<{folder: string, name: string, found: string[]}>), openInstructions: () => Promise<string>, refreshModels: () => Promise<void>,
   *          skills: () => (import("./skills.js").Skill[] | Promise<import("./skills.js").Skill[]>), skillsHome: () => (string | Promise<string>), newSkill: () => Promise<string>, interviewSkill: () => Promise<void>,
   *          createSkill: (name: string, when: string) => Promise<{file: string} | {problem: string}>,
   *          deleteSkill: (name: string) => Promise<boolean>, orgSkillsFolders: () => (string[] | Promise<string[]>), policyChanged?: () => void,
   *          testEmbedding: (model: string) => Promise<{dims: number, tokens: number}>, visible?: () => boolean,
   *          cacheDiscount?: () => {value: "on" | "off", asOf: string, how: string} | null}} hooks
   * @param {() => void} changed called whenever what the panel shows changes
   */
  constructor(context, key, hooks, changed) {
    this.context = context;
    this.key = key;
    this.hooks = hooks;
    this.changed = changed;
    /** @type {any} what the panel shows, or null when it's closed */
    this.view = null;
    /** @type {any} */
    this.timer = null;
    /** Increments on every open()/close() so an older awaiting open() never clobbers a later close(). */
    this._seq = 0;
    /** Monotonic guards for async Skills and Rules refreshes so late share reads never clobber newer state. */
    this._skillsSeq = 0;
    this._instructionsSeq = 0;
    /** Active Settings tab reported by the webview so the 1.5 s Docs poll only refreshes while Docs is shown. */
    this._activeTab = "connection";
    this._tabSeq = 0;
    this._validationSeq = 0;
    /** Monotonic token invalidating late async Brain folder picker/validation results after a newer Reset/save. */
    this._brainFolderOp = 0;
    /** Serializes `solder.brainFolder` config.update writes so out-of-order resolves cannot overwrite a newer Reset. */
    this._brainFolderWrite = Promise.resolve();
    /** @type {AbortController | null} */
    this._checkController = null;
    /** Serializes field-save mutations so an immediate Done/close waits for pending validation. */
    this._pendingSave = /** @type {Promise<void> | undefined} */ (undefined);
  }

  /** Wait for any in-flight field save/validation to finish before closing or checking overlay state. */
  async waitForPendingSaves() {
    await this._pendingSave?.catch(() => {});
  }

  /** @param {string} [tab] the tab to open at (connection, docs, skills, rules, memory or advanced); the last one used otherwise */
  async open(tab = "", extra = {}) {
    const seq = ++this._seq;
    const validTab = ["connection", "docs", "skills", "rules", "memory", "advanced"].includes(tab) ? tab : "";
    // Read the policy again; if it changed, the panel follows it too (its connection, models and docs).
    if (await policy.refresh().catch(() => false)) this.hooks.policyChanged?.();
    if (seq !== this._seq) return;
    if (validTab) { this._activeTab = validTab; this._tabSeq++; }
    const values = await this.values({ opening: true, skipWorkspace: this._activeTab === "memory" });
    if (seq !== this._seq) return;
    this.view = { open: true, tab: validTab, tabSeq: this._tabSeq, skillForm: false, notice: "", noticeKind: "", checking: false, saved: "",
      rejected: {}, keyDirty: false, needsReload: false, ...values, ...extra };
    // Poll ONLY in-memory Docs indexing/embedding progress while Docs is visible; Skills refreshes on open, tab switch,
    // explicit actions, .md save, and window focus instead of polling network shares every 1.5 s.
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (!this.view || this.hooks.visible?.() === false) return;
      if (this._activeTab === "docs") {
        const docs = this.hooks.docs();
        if (JSON.stringify(docs) !== JSON.stringify(this.view.docsStatus)) { this.view.docsStatus = docs; this.changed(); }
      }
    }, 1500);
    this.changed();
  }

  /** An explicit return to chat also supersedes an open still loading its first view. */
  cancelOpening() { this._seq++; }

  close() {
    this._seq++;
    this._skillsSeq++;
    this._instructionsSeq++;
    if (this._checkController) { this._checkController.abort(); this._checkController = null; }
    clearInterval(this.timer);
    this.timer = null;
    this.view = null;
    this.changed();
  }

  /** Refresh Skills asynchronously without blocking the UI thread or clobbering a newer/closed view. */
  async refreshSkills() {
    const view = this.view;
    if (!view) return;
    const seq = ++this._skillsSeq;
    const [skills, skillsHome] = await Promise.all([this.skills(), this.hooks.skillsHome()]);
    if (this.view !== view || seq !== this._skillsSeq) return;
    if (skillsHome !== view.skillsHome || JSON.stringify(skills) !== JSON.stringify(view.skills)) {
      Object.assign(view, { skills, skillsHome });
      this.changed();
    }
  }

  /** Refresh workspace instruction files asynchronously without blocking the UI thread or clobbering a newer/closed view. */
  async refreshInstructions() {
    const view = this.view;
    if (!view) return;
    const seq = ++this._instructionsSeq;
    const instructionsHere = await Promise.resolve(this.hooks.instructions());
    if (this.view !== view || seq !== this._instructionsSeq) return;
    if (JSON.stringify(instructionsHere) !== JSON.stringify(view.instructionsHere)) {
      view.instructionsHere = instructionsHere;
      this.changed();
    }
  }

  /** Refresh policy-derived fields and locks while the Settings screen is open. */
  async refreshPolicy() {
    if (!this.view) return;
    const seq = this._seq;
    const values = await this.values({ skipWorkspace: this._activeTab === "memory" });
    if (!this.view || seq !== this._seq) return;
    Object.assign(this.view, values);
  }

  /** Refresh models and tool/assist kinds on an open Settings view after model list or lane config changes. */
  syncModels() {
    if (!this.view) return;
    const config = solderSettings();
    const models = this.hooks.models();
    const kinds = models.map((/** @type {any} */ m) => ({ id: m.id, name: m.name, assist: laneOf(m.id, { toolModels: String(config.get("toolModels", "")),
      assistModels: config.get("assistModels", []) || [] }) === "assist" }));
    this.view.models = models;
    this.view.kinds = kinds;
    this.view.kindsListed = (config.get("assistModels", []) || []).length > 0;
  }

  /** @param {{instructionsHere?: any, skills?: any[], opening?: boolean, skipWorkspace?: boolean}} [opts] */
  async values(opts = {}) {
    const config = solderSettings();
    // The user's own folders (the organisation's are shown apart, and can't be changed here).
    const raw = config.own("docsFolders", []);
    const promptCaching = promptCachingOf(config.get("promptCaching", "auto"));
    const cacheDetected = this.hooks.cacheDiscount?.() ?? null;
    const cacheActive = effectiveCacheDiscount(promptCaching, cacheDetected?.value ?? null) === "on";
    const compactAtDefault = cacheActive ? CACHED_COMPACT_AT_TOKENS : DEFAULT_COMPACT_AT_TOKENS;
    const embeddingModel = String(config.get("embeddingModel", "")).trim();
    const compactAtConfigured = isConfigured("compactAtTokens");
    const compactAt = compactAtConfigured ? Number(config.get("compactAtTokens", compactAtDefault)) : compactAtDefault;
    const maxRoundsDefault = 0;
    const maxRoundsConfigured = isConfigured("maxRounds");
    const maxRounds = maxRoundsConfigured ? Number(config.get("maxRounds", 0)) : 0;
    // Never copy a reused or superseded share snapshot over a newer tab refresh.
    // Skip workspace filesystem probes when opening/refreshing Settings -> Memory so an offline mapped root never stalls Memory.
    const skipWs = !!opts.skipWorkspace;
    const instructionsSeq = !skipWs && opts.instructionsHere === undefined ? ++this._instructionsSeq : -1;
    const skillsSeq = !skipWs && opts.skills === undefined ? ++this._skillsSeq : -1;
    const [savedKey, keyElsewhere, instructionsHere, skills, skillsHome] = await Promise.all([
      this.key.get(),
      this.key.elsewhere(),
      skipWs ? (this.view?.instructionsHere ?? null)
        : (opts.instructionsHere !== undefined ? opts.instructionsHere : Promise.resolve(this.hooks.instructions())),
      skipWs ? (this.view?.skills ?? [])
        : (opts.skills !== undefined ? opts.skills : this.skills()),
      skipWs ? (this.view?.skillsHome ?? "")
        : (opts.skills !== undefined ? undefined : this.hooks.skillsHome()),
    ]);
    return {
      endpoint: String(config.get("endpoint", "")),
      // A key for this gateway: one saved for another gateway isn't sent here, and this one needs its own.
      hasKey: !!savedKey, keyElsewhere,
      model: String(config.get("model", "")),
      models: this.hooks.models(),
      effort: effortOf(config.get("effort", "low")),
      access: readOnly() ? "read" : "change",
      rules: String(config.get("rules", "")),
      instructionFiles: (config.get("instructionFiles", ["AGENTS.md"]) || []).join(", "),
      // This workspace's instruction file: where it goes, and whether it's there (it's one you make yourself).
      ...(opts.opening || instructionsSeq === this._instructionsSeq ? { instructionsHere } : {}),
      docs: (Array.isArray(raw) ? raw : []).map((item) => typeof item === "string" ? { path: item, about: "" }
        : { path: String(item?.path ?? ""), about: String(item?.about ?? "") }).filter((d) => d.path),
      docsStatus: this.hooks.docs(),
      docsSearch: String(config.get("docsSearch", "keyword")) === "hybrid" ? "hybrid" : "keyword",
      embeddingModel, canTestEmbedding: embeddingAllowed(embeddingModel),
      embedBudget: Number(config.get("embedDailyBudget", 250_000)),
      embedRate: Number(config.get("embedTokensPerMinute", 250_000)),
      embeddingsCache: String(config.get("embeddingsCache", "") || ""),
      promptCaching,
      cacheDetected: cacheDetected ? { value: cacheDetected.value, how: cacheDetected.how } : null,
      cacheActive,
      compactAt,
      compactAtDefault,
      compactAtCustom: compactAtConfigured && !policy.locked("compactAtTokens"),
      maxRounds,
      maxRoundsDefault,
      maxRoundsCustom: maxRoundsConfigured && !policy.locked("maxRounds"),
      assistMaxRounds: Number(config.get("assistMaxRounds", 60)),
      assistCarryTokens: Number(config.get("assistCarryTokens", 200_000)),
      modelFilter: String(config.get("modelFilter", "")),
      toolModels: String(config.get("toolModels", "")), assistSessionBlock: String(config.get("assistSessionBlock", "")),
      // Each model offered, and its kind as it is now (from the Assist models list, or else the Tool models pattern).
      kinds: this.hooks.models().map((m) => ({ id: m.id, name: m.name, assist: laneOf(m.id, { toolModels: String(config.get("toolModels", "")),
        assistModels: config.get("assistModels", []) || [] }) === "assist" })),
      kindsListed: (config.get("assistModels", []) || []).length > 0,
      storageLimit: Number(config.get("storageLimitGB", 5)),
      scratchFolder: String(config.get("scratchFolder", "") || ""),
      scratchDefault: path.join(this.context.globalStorageUri.fsPath, "scratch"),
      memoryMissing: config.inspect("automaticMemory")?.defaultValue === undefined && !policy.locked("automaticMemory"),
      brainMissing: ["brainFolder", "brainRecall", "brainAutoReview", "brainEmbed"].some((name) => config.inspect(name)?.defaultValue === undefined),
      automaticMemory: automaticMemory() ? "on" : "off",
      brainFolder: brainFolder(),
      brainFolderDefault: path.join(this.context.globalStorageUri.fsPath, "brain"),
      brainRecall: brainRecall() ? "on" : "off",
      brainAutoReview: brainAutoReview() ? "on" : "off",
      brainEmbed: brainEmbed() ? "on" : "off",
      notifyWhenAway: notifyWhenAway() ? "on" : "off",
      autoPreview: autoPreview() ? "on" : "off",
      // What the organisation enforces: those fields are shown locked. While its settings can't be read, Solder stays
      // read-only, so the access switch is locked too.
      locked: Object.fromEntries([["endpoint", "endpoint"], ["model", "model"], ["effort", "effort"], ["rules", "rules"], ["instructionFiles", "instructionFiles"],
        ["promptCaching", "promptCaching"], ["compactAt", "compactAtTokens"], ["maxRounds", "maxRounds"], ["assistMaxRounds", "assistMaxRounds"], ["assistCarryTokens", "assistCarryTokens"], ["docsSearch", "docsSearch"], ["embeddingModel", "embeddingModel"], ["embedBudget", "embedDailyBudget"], ["embedRate", "embedTokensPerMinute"], ["embeddingsCache", "embeddingsCache"], ["modelFilter", "modelFilter"],
        ["toolModels", "toolModels"], ["assistSessionBlock", "assistSessionBlock"], ["kinds", "assistModels"], ["storageLimit", "storageLimitGB"], ["scratchFolder", "scratchFolder"],
        ["access", "readOnly"], ["automaticMemory", "automaticMemory"], ["notifyWhenAway", "notifyWhenAway"], ["autoPreview", "autoPreview"]]
        .map(([field, name]) => [field, policy.locked(name) || (["access", "automaticMemory"].includes(field) && !!policy.error)])),
      orgDocs: policy.orgDocs(), docsLocked: policy.locked("docsFolders"), orgRules: policy.orgRules, policyError: policy.error,
      version: String(this.context.extension?.packageJSON?.version ?? ""),
      skillsFolders: (config.own("skillsFolders", []) || []).map((/** @type {any} */ item) => String(typeof item === "string" ? item : item?.path ?? "")).filter(Boolean),
      orgSkills: policy.orgSkills(), skillsLocked: policy.locked("skillsFolders"), skillsOffered: MAX_SKILLS,
      ...(opts.opening || skillsSeq === this._skillsSeq ? { skills, skillsHome } : {}),
    };
  }

  /**
   * The skills found, for the screen: name, when, any problem, whether it's the organisation's, and whether the model is
   * offered it (as the prompt does: those with instructions, up to MAX_SKILLS).
   */
  async skills() {
    const [orgFolders, list] = await Promise.all([
      Promise.resolve(this.hooks.orgSkillsFolders()),
      Promise.resolve(this.hooks.skills()),
    ]);
    const org = orgFolders.map((folder) => folder.toLowerCase());
    const off = offNames(solderSettings().get("skillsOff", []));
    let offered = 0;
    return list.map((skill) => {
      const isOrg = org.includes(path.dirname(skill.path).toLowerCase());
      // Your switch for it: off, and the model isn't told about it (in a project it can be switched on again). The
      // organization's are always on.
      const on = isOrg || switchedOn(skill.name, off);
      return { name: skill.name, when: skill.when, problem: skill.problem, cut: skill.cut, org: isOrg, on, offered: on && isOffered(skill) && ++offered <= MAX_SKILLS };
    });
  }

  /** @param {string} text @param {"ok" | "bad" | ""} [kind] @param {string} [tab] */
  notice(text, kind = "", tab = "") {
    if (!this.view) return;
    this.view.noticeTab = tab;
    this.view.notice = text;
    this.view.noticeKind = kind;
    this.changed();
  }

  /** A message from the settings screen. @param {any} message */
  handle(message) {
    if (!this.view) return Promise.resolve();
    // The screen this message came from. A wait below (a save, a check, a picker) can end after it was closed or
    // opened again: what comes back then goes to the screen that asked, which is no longer shown, never to another.
    const view = this.view;
    const action = String(message.action || "");
    if (action === "keyDirty") { view.keyDirty = !!message.dirty; return Promise.resolve(); }
    if (["set", "docsAbout", "clearScratchFolder", "resetBrainFolder", "resetCompactAt", "resetMaxRounds", "moveModel", "removeDocs", "removeSkills", "skillSwitch"].includes(action)) {
      const tab = this._activeTab;
      const run = () => this._handleAction(view, message, tab);
      // Start the first save on this click, even if the screen closes before the next microtask.
      const task = this._pendingSave ? this._pendingSave.then(run, run) : run();
      this._pendingSave = task;
      return task.finally(() => { if (this._pendingSave === task) this._pendingSave = undefined; });
    }
    if (action === "close") {
      // An earlier failure can still be hidden behind a different tab or a later notice.
      const seen = new Set(message.seenRejections);
      return this.waitForPendingSaves().then(() => {
        if (this.view !== view) return;
        const unseen = Object.entries(view.rejected).find(([, error]) => !seen.has(error.seq));
        if (unseen) {
          view.reveal = unseen[0];
          this._activeTab = view.tab = unseen[1].tab;
          view.tabSeq = ++this._tabSeq;
          this.changed();
          return;
        }
        this.close();
      });
    }
    return this._handleAction(view, message);
  }

  /** @param {any} view @param {any} message @param {string} [tab] */
  async _handleAction(view, message, tab = this._activeTab) {
    const current = () => this.view === view;
    if (!current()) return;
    const note = (/** @type {string} */ text, /** @type {"ok" | "bad" | ""} */ kind = "") => { if (current()) this.notice(text, kind); };
    const fail = (/** @type {string} */ field, /** @type {any} */ value, /** @type {string} */ text) => {
      if (!current()) return;
      view.saved = "";
      const notice = text + " Correct it or choose Done to discard unsaved changes.";
      view.reveal = "";
      view.rejected[field] = { tab, value: String(value ?? ""), notice, seq: ++this._validationSeq };
      this.notice(notice, "bad", tab);
    };
    const changed = () => { if (current()) this.changed(); };
    const action = String(message.action || "");
    const config = solderSettings();
    const save = async (/** @type {string} */ name, /** @type {any} */ value, /** @type {string} */ field, /** @type {any} */ rawValue = value, brainFolderOp = 0) => {
      const perform = async () => {
        if (!current()) return;
        if (name === "brainFolder" && brainFolderOp && brainFolderOp !== this._brainFolderOp) return;
        const memory = name === "automaticMemory";
        const reloadNotice = memory
          ? "Automatic memory isn’t registered yet after updating Solder. Click Reload Window — or close all VS Code windows and reopen VS Code (Developer: Reload Window), then try again."
          : `Couldn't save solder.${name} because VS Code hasn't loaded Solder's updated settings yet. Click Reload Window — or close all VS Code windows and reopen VS Code (Developer: Reload Window), then try again.`;
        const failReload = (/** @type {string} */ text) => {
          if (!current()) return;
          view.saved = "";
          view.needsReload = true;
          this.notice(text, "bad", tab);
        };
        if (memory) view.saved = "";
        try {
          if (memory && config.inspect(name)?.defaultValue === undefined) { failReload(reloadNotice); return; }
          await config.update(name, value, vscode.ConfigurationTarget.Global);
          if (memory && (solderSettings().inspect(name)?.globalValue !== value || automaticMemory() !== value)) {
            failReload("Automatic memory didn’t change. Check organization policy or reload the window (Developer: Reload Window).");
            return;
          }
        } catch (error) {
          if (UNREGISTERED_SETTING_RE.test(messageOf(error))) { failReload(reloadNotice); return; }
          fail(field, rawValue, `Couldn't save that setting: ${messageOf(error)}`);
          return;
        }
        if (!current()) return;
        if (name === "brainFolder" && brainFolderOp && brainFolderOp !== this._brainFolderOp) return;
        const reuse = {
          ...(name === "instructionFiles" ? {} : { instructionsHere: view.instructionsHere }),
          ...(name === "skillsFolders" || name === "skillsOff" ? {} : { skills: view.skills }),
        };
        const nextValues = await this.values({ ...reuse, skipWorkspace: this._activeTab === "memory" });
        if (!current()) return;
        if (name === "brainFolder" && brainFolderOp && brainFolderOp !== this._brainFolderOp) return;
        delete view.rejected[field];
        const folderNotice = name === "brainFolder"
          ? (value
            ? `Brain folder saved: ${value}. Loading pages… Existing files in your previous folder were not moved or deleted.`
            : `Brain folder reset to default (${nextValues.brainFolderDefault}). Existing files in your previous folder were not moved or deleted.`)
          : "";
        Object.assign(view, nextValues, {
          saved: field,
          notice: folderNotice,
          noticeKind: folderNotice ? "ok" : "",
          noticeTab: folderNotice ? "memory" : "",
          needsReload: false,
        });
        changed();
      };
      if (name === "brainFolder") {
        const queued = this._brainFolderWrite.then(perform, perform);
        this._brainFolderWrite = queued.catch(() => {});
        return queued;
      }
      return perform();
    };
    switch (action) {
      case "tab": {
        const nextTab = String(message.tab || "").trim();
        if (["connection", "docs", "skills", "rules", "memory", "advanced"].includes(nextTab)) {
          this._activeTab = nextTab;
          if (nextTab === "docs") {
            const docs = this.hooks.docs();
            if (JSON.stringify(docs) !== JSON.stringify(view.docsStatus)) { view.docsStatus = docs; changed(); }
          } else if (nextTab === "skills") {
            await this.refreshSkills();
          } else if (nextTab === "rules") {
            await this.refreshInstructions();
          }
        }
        return;
      }
      case "vscodeSettings": await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:gremnar.solder"); return;
      case "reloadWindow": await vscode.commands.executeCommand("workbench.action.reloadWindow"); return;
      case "set": {
        const field = String(message.field || "");
        const value = message.value;
        const policyMap = /** @type {Record<string, string>} */ ({ compactAt: "compactAtTokens", embedBudget: "embedDailyBudget", embedRate: "embedTokensPerMinute", kinds: "assistModels", storageLimit: "storageLimitGB", access: "readOnly" });
        const policyField = policyMap[field] || field;
        if (["access", "automaticMemory"].includes(field) && policy.error) { fail(field, value, READ_ONLY_UNREAD); return; }
        if (view.locked?.[field] || policy.locked(policyField)) { fail(field, value, "Your organization sets this."); return; }
        if (field === "endpoint") {
          const endpoint = String(value || "").trim();
          if (endpoint) { try { new GatewayClient({ endpoint, apiKey: "" }); } catch (error) { fail(field, value, messageOf(error)); return; } }
          await save("endpoint", endpoint, field, value);
          if (endpoint && view.keyElsewhere) note("The saved key is another gateway's, so it isn't sent to this one. Enter this gateway's key.", "bad");
        } else if (field === "model") await save("model", String(value || "").trim(), field, value);
        else if (field === "effort" && /** @type {readonly string[]} */ (EFFORT_LEVELS).includes(value)) await save("effort", value, field, value);
        // Read-only mode: only ever changed here, by you (Solder never turns it on by itself).
        else if (field === "access" && ["read", "change"].includes(value)) await save("readOnly", value === "read", field, value);
        else if (field === "rules") await save("rules", String(value ?? "").trim(), field, value);
        else if (field === "instructionFiles") {
          await save("instructionFiles", String(value || "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean), field, value);
        } else if (field === "promptCaching" && ["auto", "on", "off"].includes(value)) {
          await save("promptCaching", value, field, value);
        } else if (field === "compactAt") {
          if (String(value ?? "").trim() === "") {
            await save("compactAtTokens", undefined, field, value);
            return;
          }
          const n = Math.round(Number(value));
          if (!Number.isFinite(n) || n < 30_000) { fail(field, value, "Compact at needs to be 30,000 tokens or more."); return; }
          await save("compactAtTokens", n, field, value);
        } else if (field === "maxRounds") {
          if (String(value ?? "").trim() === "") {
            await save("maxRounds", undefined, field, value);
            return;
          }
          const n = Math.round(Number(value));
          if (!Number.isFinite(n) || n < 0 || n > 1000) { fail(field, value, "Max rounds needs to be 0 (unlimited) or between 1 and 1000."); return; }
          await save("maxRounds", n, field, value);
        } else if (field === "assistMaxRounds") {
          const n = Math.round(Number(value));
          if (!Number.isFinite(n) || n < 1 || n > 200) { fail(field, value, "Assist max rounds needs to be between 1 and 200."); return; }
          await save("assistMaxRounds", n, field, value);
        } else if (field === "assistCarryTokens") {
          const n = Math.round(Number(String(value ?? "").replace(/[,_\s]/g, "")));
          if (!Number.isFinite(n) || n < 20_000 || n > 900_000) { fail(field, value, "Assist carry-over needs to be between 20,000 and 900,000 tokens."); return; }
          await save("assistCarryTokens", n, field, value);
        } else if (field === "docsSearch" && ["keyword", "hybrid"].includes(value)) await save("docsSearch", value, field, value);
        else if (field === "embeddingModel") await save("embeddingModel", String(value || "").trim(), field, value);
        else if (field === "embeddingsCache") {
          const folder = String(value || "").trim();
          if (folder && !path.isAbsolute(folder.replace(/^~(?=$|[\\/])/, "C:\\"))) { fail(field, value, "The shared embeddings folder needs a full path, such as \\\\server\\share\\solder-embeddings."); return; }
          await save("embeddingsCache", folder, field, value);
        }
        else if (field === "embedBudget") {
          const raw = String(value ?? "").replace(/[,_\s]/g, "");
          const tokens = Number(raw);
          if (!raw || !Number.isInteger(tokens) || tokens < 0 || tokens > 100_000_000) { fail(field, value, "A whole number of tokens, from 0 to 100,000,000."); return; }
          if (policy.locked("embedDailyBudget")) { fail(field, value, "Your organization sets this."); return; }
          this.hooks.clearEmbedRaise?.();
          await save("embedDailyBudget", tokens, field, value);
        }
        else if (field === "embedRate") {
          const raw = String(value ?? "").replace(/[,_\s]/g, "");
          const tokens = Number(raw);
          if (!raw || !Number.isInteger(tokens) || tokens < 0 || tokens > 100_000_000) { fail(field, value, "A whole number of tokens a minute, from 0 (no limit) to 100,000,000."); return; }
          await save("embedTokensPerMinute", tokens, field, value);
        }
        else if (field === "modelFilter") {
          const text = String(value || "").trim();
          try { if (text) new RegExp(text); } catch { fail(field, value, "That model filter isn't a valid regular expression."); return; }
          await save("modelFilter", text, field, value);
        } else if (field === "toolModels") {
          const text = String(value || "").trim();
          try { if (text) new RegExp(text); } catch { fail(field, value, "That Tool models pattern isn't a valid regular expression."); return; }
          await save("toolModels", text, field, value);
        } else if (field === "assistSessionBlock") {
          const text = String(value || "").trim();
          if (text && !/^[A-Za-z_][\w.-]{0,63}$/.test(text)) { fail(field, value, "The Assist session block is one name, such as session: letters, digits, _ . and -."); return; }
          await save("assistSessionBlock", text, field, value);
        } else if (field === "storageLimit") {
          const n = Number(value);
          if (!Number.isFinite(n) || n < 0.1) { fail(field, value, "The storage limit needs to be 0.1 GB or more."); return; }
          await save("storageLimitGB", n, field, value);
        } else if (field === "scratchFolder") {
          const raw = String(value || "").trim();
          if (raw && !validScratchRoot(raw)) {
            fail(field, value, "Scratch folder must be a local full path (not a network share or drive root), such as C:\\Work\\scratch.");
            return;
          }
          await save("scratchFolder", raw, field, value);
        } else if (field === "automaticMemory" && ["on", "off"].includes(value)) {
          await save("automaticMemory", value === "on", field, value);
          if (value === "on" && automaticMemory()) await this.hooks.onBrainEnabled?.();
        } else if (field === "brainRecall" && ["on", "off"].includes(value)) {
          await save("brainRecall", value === "on", field, value);
        } else if (field === "brainAutoReview" && ["on", "off"].includes(value)) {
          await save("brainAutoReview", value === "on", field, value);
        } else if (field === "brainEmbed" && ["on", "off"].includes(value)) {
          if (value === "on") {
            try {
              const ok = await this.hooks.confirmBrainEmbed?.();
              if (ok === false) return;
            } catch (err) {
              fail(field, value, messageOf(err));
              return;
            }
          }
          await save("brainEmbed", value === "on", field, value);
        } else if (field === "brainFolder") {
          const op = ++this._brainFolderOp;
          const chosen = String(value || "").trim();
          if (chosen && !path.isAbsolute(chosen)) { fail(field, value, "Brain folder must be a full path."); return; }
          try {
            if (chosen) {
              note("Checking Brain folder…");
              await this.hooks.validateBrainFolder?.(chosen);
            }
          } catch (err) {
            if (op !== this._brainFolderOp) return;
            fail(field, value, messageOf(err));
            return;
          }
          if (!current() || op !== this._brainFolderOp) return;
          await save("brainFolder", chosen, field, value, op);
        } else if (field === "notifyWhenAway" && ["on", "off"].includes(value)) {
          await save("notifyWhenAway", value === "on", field, value);
        } else if (field === "autoPreview" && ["on", "off"].includes(value)) {
          await save("autoPreview", value === "on", field, value);
        }
        return;
      }
      case "key": {
        const key = String(message.key || "").trim();
        await this.key.save(key);
        await this.hooks.refreshModels();
        const nextValues = await this.values({ instructionsHere: view.instructionsHere, skills: view.skills });
        if (!current()) return;
        Object.assign(view, nextValues, { saved: "key", keyDirty: false });
        note(key ? "Key saved." : "Key removed.", "ok");
        return;
      }
      case "check": {
        view.checking = true;
        note("Checking…");
        try {
          policy.gate();
          const key = await this.key.get();
          if (!current()) return;
          if (this._checkController) this._checkController.abort();
          const controller = new AbortController();
          this._checkController = controller;
          const timer = setTimeout(() => controller.abort(), 30_000);
          let ids;
          try { ids = await new GatewayClient({ endpoint: String(config.get("endpoint", "")), apiKey: key }).models(controller.signal); }
          finally { clearTimeout(timer); if (this._checkController === controller) this._checkController = null; }
          if (!current()) return;
          view.checking = false;
          note(`Connected: the gateway lists ${ids.length} model${ids.length === 1 ? "" : "s"}.`, "ok");
          if (current()) await this.hooks.refreshModels();
          if (current()) this.syncModels();
          changed();
        } catch (error) {
          if (!current()) return;
          view.checking = false;
          note(messageOf(error), "bad");
        }
        return;
      }
      case "addDocs": {
        if (view.docsLocked) { note("Your organization sets the docs folders.", "bad"); return; }
        const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true,
          openLabel: "Use as docs", title: "Solder: folders of your own reference docs" });
        if (!picked?.length) return;
        const docs = ownDocs(config);
        for (const uri of picked) if (!docs.some((d) => d.path.toLowerCase() === uri.fsPath.toLowerCase())) docs.push({ path: uri.fsPath, about: "" });
        await save("docsFolders", stored(docs), "docs");
        return;
      }
      case "removeDocs": {
        if (view.docsLocked || policy.locked("docsFolders")) { note("Your organization sets the docs folders.", "bad"); return; }
        // The row by its path, in the setting as it is now (another window may have changed it since this screen read it).
        const gone = String(view.docs[Number(message.index)]?.path ?? "").toLowerCase();
        const docs = ownDocs(config).filter((d) => d.path.toLowerCase() !== gone);
        await save("docsFolders", stored(docs), "docs");
        return;
      }
      case "docsAbout": {
        if (view.docsLocked || policy.locked("docsFolders")) { note("Your organization sets the docs folders.", "bad"); return; }
        const shown = String(view.docs[Number(message.index)]?.path ?? "").toLowerCase();
        const docs = ownDocs(config);
        const index = docs.findIndex((d) => d.path.toLowerCase() === shown);
        if (!shown || index < 0) {
          const nextValues = await this.values({ instructionsHere: view.instructionsHere, skills: view.skills });
          if (!current()) return;
          Object.assign(view, nextValues);
          changed();
          return;
        }
        docs[index] = { ...docs[index], about: String(message.value || "").trim() };
        await save("docsFolders", stored(docs), "docs-" + index);
        return;
      }
      case "addSkills": {
        if (view.skillsLocked) { note("Your organization sets the skills folders.", "bad"); return; }
        const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true,
          openLabel: "Use for skills", title: "Solder: folders of your skills (one .md file each)" });
        if (!picked?.length) return;
        const folders = ownSkillsFolders(config);
        for (const uri of picked) if (!folders.some((/** @type {string} */ f) => f.toLowerCase() === uri.fsPath.toLowerCase())) folders.push(uri.fsPath);
        await save("skillsFolders", folders, "skills");
        return;
      }
      case "removeSkills": {
        if (view.skillsLocked || policy.locked("skillsFolders")) { note("Your organization sets the skills folders.", "bad"); return; }
        const gone = String(view.skillsFolders[Number(message.index)] ?? "").toLowerCase();
        const folders = ownSkillsFolders(config).filter((folder) => folder.toLowerCase() !== gone);
        await save("skillsFolders", folders, "skills");
        return;
      }
      case "openSkill": {
        const list = await Promise.resolve(this.hooks.skills());
        if (!current()) return;
        const skill = list.find((s) => s.name === String(message.name || ""));
        if (skill) await vscode.window.showTextDocument(vscode.Uri.file(skill.path), { preview: false });
        return;
      }
      case "newSkill": Object.assign(view, { skillForm: true, notice: "", noticeKind: "" }); changed(); return;
      case "interviewSkill": await this.hooks.interviewSkill(); return;
      case "cancelSkill": Object.assign(view, { skillForm: false, notice: "", noticeKind: "" }); changed(); return;
      case "moveModel": {
        // A model moved to the other kind: the Assist models list is saved whole (made from the current kinds the first time).
        if (view.locked?.kinds) { note("Your organization sets which models are which.", "bad"); return; }
        const id = String(message.name || "");
        // From the list as it's saved (models the filter hides, or the gateway left out this time, stay on it); made
        // from the current kinds only the first time.
        const saved = (config.get("assistModels", []) || []).map(String);
        const assist = saved.length ? saved : view.kinds.filter((/** @type {any} */ m) => m.assist).map((/** @type {any} */ m) => m.id);
        const others = assist.filter((/** @type {string} */ m) => m.toLowerCase() !== id.toLowerCase());
        const next = message.index === 1 ? [...others, id] : others;
        // The last Assist model made a Tool model: an empty list means "go by the Tool models pattern", which would
        // make it an Assist model again. So the pattern goes too, when it's yours to change.
        if (!next.length && String(config.get("toolModels", "") || "").trim() && !policy.locked("toolModels")) {
          await config.update("toolModels", "", vscode.ConfigurationTarget.Global);
        }
        await save("assistModels", next, "kinds");
        return;
      }
      case "refreshModels": {
        note("Asking the gateway for its models…");
        await this.hooks.refreshModels();
        const nextValues = await this.values({ instructionsHere: view.instructionsHere, skills: view.skills });
        if (!current()) return;
        Object.assign(view, nextValues, { models: this.hooks.models() });
        note(`The gateway lists ${view.models.length} model${view.models.length === 1 ? "" : "s"}.`, "ok");
        return;
      }
      case "createSkill": {
        // Its name and when to use it, from the form; the skills folder is made if there's none yet.
        const made = await this.hooks.createSkill(String(message.name || ""), String(message.when || ""));
        if (!current()) return;
        if ("problem" in made) { note(made.problem, "bad"); return; }
        const nextValues = await this.values({ instructionsHere: view.instructionsHere });
        if (!current()) return;
        Object.assign(view, nextValues, { skillForm: false, saved: "skills", notice: "Made: write its instructions in the editor.", noticeKind: "ok" });
        changed();
        return;
      }
      case "skillSwitch": {
        // On or off everywhere: the setting holds the names that are off.
        const currentSkills = await this.skills();
        if (!current()) return;
        const skill = currentSkills.find((item) => item.name === String(message.name || ""));
        if (!skill || skill.org) return;
        const key = skill.name.toLowerCase();
        const off = offNames(config.get("skillsOff", [])).filter((name) => name !== key);
        if (skill.on) off.push(key);
        await config.update("skillsOff", off.length ? off : undefined, vscode.ConfigurationTarget.Global);
        if (!current()) return;
        await this.refreshSkills();
        if (!current()) return;
        Object.assign(view, { notice: "", noticeKind: "" });
        changed();
        return;
      }
      case "deleteSkill": {
        if (await this.hooks.deleteSkill(String(message.name || ""))) {
          if (!current()) return;
          await this.refreshSkills();
        }
        return;
      }
      case "openInstructions": {
        const problem = await this.hooks.openInstructions();
        if (!current()) return;
        await this.refreshInstructions();
        note(problem, problem ? "bad" : "");
        return;
      }
      case "pickBrainFolder": {
        const op = ++this._brainFolderOp;
        const currentFolder = brainFolder() || path.join(this.context.globalStorageUri.fsPath, "brain");
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
          openLabel: "Use as Brain folder", title: "Solder: folder for your Brain Markdown wiki",
          ...(currentFolder ? { defaultUri: vscode.Uri.file(currentFolder) } : {}),
        });
        const chosen = picked?.[0]?.fsPath;
        if (!chosen || !current() || op !== this._brainFolderOp) return;
        try {
          note("Checking Brain folder…");
          await this.hooks.validateBrainFolder?.(chosen);
        } catch (err) {
          if (op !== this._brainFolderOp) return;
          note(messageOf(err), "bad");
          return;
        }
        if (!current() || op !== this._brainFolderOp) return;
        await save("brainFolder", chosen, "brainFolder", chosen, op);
        return;
      }
      case "resetBrainFolder": {
        const op = ++this._brainFolderOp;
        await save("brainFolder", "", "brainFolder", "", op);
        return;
      }
      case "pickScratchFolder": {
        if (view.locked?.scratchFolder) { note("Your organization sets the scratch folder.", "bad"); return; }
        const start = validScratchRoot(String(config.get("scratchFolder", "") || ""));
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
          openLabel: "Use as scratch folder", title: "Solder: parent folder for per-chat scratch folders",
          ...(start ? { defaultUri: vscode.Uri.file(start) } : {}),
        });
        const chosen = picked?.[0]?.fsPath;
        if (!chosen) return;
        if (!validScratchRoot(chosen)) {
          note("Scratch folder must be a local full path (not a network share or drive root).", "bad");
          return;
        }
        await save("scratchFolder", chosen, "scratchFolder");
        return;
      }
      case "clearScratchFolder": {
        if (view.locked?.scratchFolder) { note("Your organization sets the scratch folder.", "bad"); return; }
        await save("scratchFolder", "", "scratchFolder");
        return;
      }
      case "reindex": this.hooks.refreshDocs(); note("Indexing the docs folders in the background.", "ok"); return;
      case "startEmbedding":
        this.hooks.startEmbedding();
        Object.assign(view, { docsStatus: this.hooks.docs() });
        note("Embedding in the background. You can close Settings: it carries on.", "ok");
        return;
      case "stopEmbedding":
        this.hooks.stopEmbedding();
        Object.assign(view, { docsStatus: this.hooks.docs() });
        note("Embedding stopped. What's embedded is kept, and search by meaning uses it.", "ok");
        return;
      case "raiseEmbedBudget":
        if (policy.locked("embedDailyBudget")) { note("Your organization sets the daily embedding budget.", "bad"); return; }
        this.hooks.raiseEmbedBudget();
        Object.assign(view, { docsStatus: this.hooks.docs() });
        note("Raised for today (until midnight UTC).", "ok");
        return;
      case "resetCompactAt":
        if (view.locked?.compactAt) { note("Your organization sets this.", "bad"); return; }
        await save("compactAtTokens", undefined, "compactAt");
        return;
      case "resetMaxRounds":
        if (view.locked?.maxRounds) { note("Your organization sets this.", "bad"); return; }
        await save("maxRounds", undefined, "maxRounds");
        return;
      case "testEmbedding": {
        const model = String(solderSettings().get("embeddingModel", "")).trim();
        if (!model) { note("Type the embeddings model's id first.", "bad"); return; }
        if (!embeddingAllowed(model)) { note("Your organization does not allow this embeddings model.", "bad"); return; }
        note("Testing the embeddings model…");
        try {
          const { dims, tokens } = await this.hooks.testEmbedding(model);
          if (current()) view.docsStatus = this.hooks.docs();
          note(`It works: ${dims.toLocaleString("en-US")} numbers for each passage${tokens ? `, ${tokens} tokens for that test` : ""}.`, "ok");
        } catch (error) {
          note(messageOf(error), "bad");
        }
        return;
      }
    }
  }
}

/** Your own docs folders, as the setting holds them now. @param {any} config @returns {{path: string, about: string}[]} */
function ownDocs(config) {
  const raw = config.own("docsFolders", []);
  return (Array.isArray(raw) ? raw : []).map((item) => typeof item === "string" ? { path: item, about: "" }
    : { path: String(item?.path ?? ""), about: String(item?.about ?? "") }).filter((d) => d.path);
}

/** Your own skills folders, as the setting holds them now. @param {any} config @returns {string[]} */
function ownSkillsFolders(config) {
  return (config.own("skillsFolders", []) || []).map((/** @type {any} */ item) => String(typeof item === "string" ? item : item?.path ?? "")).filter(Boolean);
}

/** @param {{path: string, about: string}[]} docs */
function stored(docs) {
  return docs.map((d) => d.about ? { path: d.path, about: d.about } : d.path);
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

module.exports = { SettingsScreen };
