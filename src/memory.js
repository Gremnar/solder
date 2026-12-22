// @ts-check
"use strict";
// Automatic memory only. Never enumerate personal notes or chats.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { KnowledgeError, digest, validate, freshness, snapshot, problem } = require("./knowledge.js");
const rows = require("./memory-store.js");
const { CHANGED } = rows;
const { MemorySearch } = require("./memory-search.js");
const { laneOf } = require("./lanes.js");
const { TEXTS } = require("./prompt.js");

/** @typedef {import("./knowledge.js").Scope} Scope */
/** @typedef {import("./knowledge.js").Source} Source */
/** @typedef {import("./memory-store.js").Fact} Fact */
/** @typedef {{id:string, binding:string, index:number, hash:string, text:string, personal:boolean, started:number, newer:string[]}} Candidate */
/** @typedef {import("./memory-store.js").State} State */
// Folder keys are SHA-256 digests. This row is local to the VS Code profile.
const PROFILE = { key: "personal" };
const TOPIC = /^[a-z][a-z0-9-]{2,47}$/;
const PRIVATE = /(?:https?:\/\/|[a-z]:[\\/]|\\\\|\S+@\S+|\b(?:password|passwd|bearer|secret|api[_ -]?key|access[_ -]?token)\b)/i;

// A long command, slug or path alone says little. Keep rejecting long
// opaque values with encoding markers, hex strings or mixed digits.
/** @param {string} text */
function privateData(text) {
  return PRIVATE.test(text) || (text.match(/[a-z0-9_+/=-]{36,}/gi) || [])
    .some(token => /[+=]|[a-f0-9]{36}|\d[a-z_-]+\d/i.test(token) || (/\d/.test(token) && !/[-/]/.test(token)));
}

/** @param {string} text */
function issue(text) {
  if (text.length > 320) return "Use up to 320 characters.";
  if (privateData(text)) return "Remove private details and credentials.";
  return problem(text);
}

/** @param {Fact} fact */
function valid(fact) {
  validate(fact);
  return typeof fact.topic === "string" && TOPIC.test(fact.topic) && !privateData(fact.topic)
    && !issue(fact.text) && (fact.kind === "Finding") === !!fact.source && Number.isSafeInteger(fact.updated);
}

/** @param {string} text */
function terms(text) {
  return new Set((text.toLowerCase().replace(/\b(?:uis?|interfaces?)\b/g, "interface").match(/[\p{L}\p{N}]{3,}/gu) || []).filter(t =>
    !/^(?:and|are|can|could|current|does|for|from|have|how|our|please|project|should|that|the|this|use|using|what|when|where|which|why|will|with|you|file|code|change|update|need|about|would)$/.test(t)));
}

/** @param {Set<string>} words @param {string} text */
function overlap(words, text) {
  return [...terms(text)].filter(t => words.has(t));
}

const NO_SAVE = /(?:do not|don['’]t|never)\s+(?:save|remember|store|share|learn)|\b(?:keep (?:it|this) private|off the record)\b/i;
const UNCERTAIN = /\b(?:maybe|probably|presumably|apparently|today|tomorrow|temporarily|temporary|todo|might|guess|perhaps|experiment|for now|this time)\b/i;

/** Take at most one standalone user sentence, never the composed message.
 * Only the reviewer decides whether this really is a lasting decision.
 * @param {string} question */
function candidate(question) {
  if (typeof question !== "string" || issue(question) || NO_SAVE.test(question) ||
      /[{}|]|\x60{3}|\b(?:private|confidential|sensitive|credential|token|pin)\b/i.test(question)) return "";
  const sentence = question.split(/(?<=[.!])\s+/, 1)[0];
  if (sentence.length > 240 || sentence.includes("?") || UNCERTAIN.test(sentence)) return "";
  if (preference(sentence)) {
    // Never detach a preference from a later scope restriction. A project
    // proposal can still stay local, but no reviewer gets the stripped sentence.
    const rest = question.slice(sentence.length).trim();
    if (/\b(?:(?:only|just|solely)\s+(?:in|for|on|here|within|this)|local to|specific to|doesn['’]t apply|not (?:elsewhere|globally))\b/i.test(question) ||
        /\b(?:locally|elsewhere|anywhere else|outside|global(?:ly)?|generali[sz]e|(?:keep|limit|restrict|confine) (?:it|this|that) (?:to|in|within|for))\b/i.test(rest)) return "";
    const scope = /\b(?:here|local|projects?|repos?|repositor(?:y|ies)|workspaces?|folders?|codebases?|app|tool|utility|temporary|this time)\b/i;
    const limit = /\b(?:keep|limit(?:ed)?|restrict(?:ed)?|confine[ds]?|only|just|alone|solely|specific|other|not|never|don['’]t)\b/i;
    for (const part of rest.split(/(?<=[.!?])\s+/)) {
      if (scope.test(part) && (!part.endsWith("?") || limit.test(part))) return "";
    }
    return sentence;
  }
  if (terms(sentence).size < 2 && !/^i (?:use|need|require) /i.test(sentence)) return "";
  return /\b(?:uses?|always|never|decided|decision|chose[n]?|standard(?:ize)?|prefers?|default|require[sd]?|adopt(?:ed)?|switch(?:ed)?|going forward|from now on|instead of|must)\b/i.test(sentence)
    ? sentence : "";
}

// Personal memory is extractive. A model can select a screened statement,
// never send its own prose, file evidence or a project-specific slug elsewhere.
const LOCAL = /[\\/:;]|[a-z0-9_]\.[a-z_]|(?:^|\s)[.~]\w|\b(?:here|this|these|that|those|our|we|local|locally|except|unless|when|because|but|while|if|repo(?:sitory)?|workspace|folder|utility|module|package|service|server|client|app|application|architecture|schema|database|path|bug|issue|error|fix|troubleshoot|file|script|project)\b/i;

// "Across my workspace" stays local. "Across my workspaces" and "in every workspace" can travel.
const GENERAL = /\b(?:(?:across (?:all (?:of )?)?|(?:in|for|on) all (?:of )?)(?:my )?(?:work|projects|repos|workspaces)|(?:in|for|on) every (?:project|repo|workspace))\b/i;

/** @param {string} text Screened first sentence of the current typed message. */
function preference(text) {
  const body = text.replace(GENERAL, "").replace(/^[ ,]+|[ ,.!\s]+$/g, "");
  const rest = body.replace(/^i(?: (?:work in|develop in|am on|am limited to)|['’]m (?:on|limited to))\s+/i, "I use ");
  if (!rest || LOCAL.test(rest)) return false;
  if (GENERAL.test(text)) return /^(?:i |my |always |never |use |prefer )/i.test(rest);
  // Without explicit general scope, a preposition may introduce a local name.
  const style = rest.replace(/\s+with (?:short|brief|concise|detailed|inline) (?:comments?|examples?|explanations?)$/i, "");
  if (/\b(?:in|on|for|at|with|under|using|from)\s+/i.test(style)) return false;
  const environment = /^i (?:now )?(?:only )?(?:use|have|need|run) (?:windows|powershell|linux|macos)\b/i.test(rest);
  return environment || /^(?:i (?:now )?(?:always|never|prefer|like)|my (?:default|preference))\b/i.test(body)
    && /\b(?:powershell|windows|terminals?|shell|editor|uis?|interfaces?|layouts?|menus?|themes?|fonts?|responses?|answers?|replies|explanations?|indentation|spaces|tabs|comments?|examples?|tests?|diffs?|commits?|formatting|naming|types?|tools?)\b/i.test(body);
}

/** @param {string} text */
function subjects(text) {
  const words = terms(text);
  for (const word of ["across", "all", "work", "projects", "repos", "workspaces", "every", "always", "never", "default",
    "prefer", "like", "want", "need", "usually", "generally", "instead", "now"]) words.delete(word);
  return words;
}

/** A pinned topic is always protected. Guard close paraphrases too, without
 * treating an incidental shared word as a conflict.
 * @param {Fact} fact @param {string} text */
function protects(fact, text) {
  const a = subjects(fact.text), b = subjects(text);
  const shared = [...a].filter(t => b.has(t)).length;
  return shared >= 2 && shared * 2 >= Math.max(a.size, b.size);
}

/** An explicit reversal must name the subject. A question, elapsed time or
 * a different file hash is never grounds to retire an observation.
 * @param {Fact} fact @param {string} evidence */
function reversal(fact, evidence) {
  if (issue(evidence) || evidence.includes("?") || UNCERTAIN.test(evidence) ||
      /\b(?:if|unless|not|never|still|could|would|should|don['’]t|didn['’]t|hasn['’]t|haven['’]t|isn['’]t)\b/i.test(evidence)) return false;
  // Require a direct assertion. A retirement verb anywhere in a quotation,
  // hypothetical or example is not evidence about the named item.
  const claim = evidence.replace(GENERAL, "").replace(/^[ ,]+|[ .!]+$/g, "");
  const action = /\b(?:no longer (?:used?|using|prefer|need|support)|stop(?:ped)? using|obsolete|retired|discontinued|removed|replaced|abandoned)\b/i.exec(claim);
  if (!action) return false;
  const before = claim.slice(0, action.index).trim(), after = claim.slice(action.index + action[0].length).trim();
  const direct = /^(?:we|i)(?: have|['’]ve| are| am)?$/i.test(before) || (!before && /^stop using$/i.test(action[0]));
  const target = direct ? after : !after && before.replace(/ (?:is|are|was|were|has been|have been)$/i, "");
  if (!target) return false;
  // Unlike recall, keep short identifiers and require the complete topic.
  // Also reject extra subjects such as imports in a statement about exports.
  const names = (/** @type {string} */ s) => s.toLowerCase().replace(/\b(?:uis?|interfaces?)\b/g, "interface").match(/[\p{L}\p{N}]+/gu) || [];
  const words = names(target), topic = names(fact.topic);
  const known = new Set([...topic, ...names(fact.text), "the", "for", "in"]);
  return topic.every(t => words.includes(t)) && words.every(t => known.has(t));
}

/** @param {Fact} fact @param {boolean} personal */
function describe(fact, personal) {
  return { topic: fact.topic, kind: personal ? "Preference" : fact.kind, text: fact.text, updated: new Date(fact.updated).toISOString(), ...(fact.pinned ? { userEdited: true } : {}) };
}

class ProjectMemory {
  /** @param {import("./knowledge-ui.js").KnowledgeUI} ui */
  constructor(ui) {
    this.ui = ui;
    this.panel = ui.panel;
    this.search = new MemorySearch(ui);
    /** @type {AbortController|undefined} */
    this.pending = undefined;
    // Per window, not chat history or SQLite. Forget, corrections and consent
    // changes invalidate prior candidates even if another window made the change.
    /** @type {Map<string,{rev:string, turns:number, entries:Candidate[]}>} */
    this.recent = new Map();
  }

  /** @param {{key:string}} scope @param {import("node:sqlite").DatabaseSync} [db] @param {string} [endpoint] @returns {State} */
  read(scope, db, endpoint) {
    if (!db) return this.ui.store.withDB(client => this.read(scope, client, endpoint));
    return rows.read(db, scope.key, valid, endpoint);
  }

  /** Picker actions check the grant and, when editing, just the selected row.
   * @param {{key:string}} scope @param {State} state @param {import("./memory-store.js").Change} [edit] */
  write(scope, state, edit) {
    const key = scope.key;
    this.ui.store.withDB(db => {
      db.exec("BEGIN IMMEDIATE");
      const now = rows.head(db, key);
      if (now.rev !== state.rev) throw new KnowledgeError(CHANGED);
      if (edit) {
        if (edit.next && !valid(edit.next)) throw new KnowledgeError("Invalid automatic memory.");
        rows.change(db, key, edit);
        if (edit.old) now.epoch++;
      } else {
        if (now.meaning !== state.meaning) db.prepare("DELETE FROM memory_vectors WHERE scope=?").run(key);
        rows.configure(db, key, state);
        if (now.reviewModel !== state.reviewModel || now.grant !== state.grant) {
          now.turns = 0;
          delete now.reviewed;
        }
      }
      rows.clock(db, key, now);
      db.exec("COMMIT");
    });
  }

  /** @param {any} chat */
  route(chat) {
    this.ui.gate();
    const recipient = this.panel.knowledgeRecipient(chat);
    const { endpoint } = JSON.parse(recipient);
    return { recipient, endpoint: digest(endpoint), origin: new URL(endpoint).origin };
  }

  /** Only an explicitly confirmed, currently offered Assist id on the same client. */
  candidates() {
    const p = this.panel, s = p.settings();
    if (s.readOnly || p.modelsProblem || !p.listedClient || p.listedClient !== p.client()) return [];
    return p.models.map(m => m.id).filter(id => laneOf(id, s) === "assist" &&
      (!s.modelAllowed || s.modelAllowed(id)) && (!s.modelLocked || s.model === id));
  }

  /** @param {Scope} scope */
  status(scope, personal = false) {
    try {
      const state = this.read(personal ? PROFILE : scope);
      const mode = !state.endpoint ? "Off" : personal && this.read(scope).exclude ? "Paused here" : this.panel.settings().readOnly ? "Paused (read-only)"
        : state.endpoint === this.route(this.panel.chat).endpoint ? "On" : "Paused (gateway changed)";
      return mode + " · " + state.facts.length + " memories" + (state.damaged.length ? " · " + state.damaged.length + " unreadable" : "") + " · " + (personal ? "Across trusted projects in this profile" : scope.root);
    } catch { return "Check availability"; }
  }

  /** @param {Scope} scope */
  async open(scope, personal = false) {
    const target = personal ? PROFILE : scope;
    const title = personal ? "Personal memory · This VS Code profile" : "Project memory · " + scope.root;
    const win = this.ui.api.window, p = this.panel;
    const current = () => {
      if (p.syncChat() === "gone" || !this.ui.choices(p.chat, true).some(s => s.binding === scope.binding))
        throw new KnowledgeError(CHANGED);
    };
    current();
    const state = this.read(target);
    const local = personal ? this.read(scope) : state;
    const on = !!state.endpoint;
    const canSetup = () => {
      try { return on && !p.settings().readOnly && this.route(p.chat).endpoint === state.endpoint; }
      catch { return false; } // Keep Off, inspect and Forget available.
    };
    const pausedByProject = personal && !local.exclude && local.reviewModel && local.reviewModel !== state.reviewModel &&
      local.endpoint === state.endpoint && canSetup();
    const setup = canSetup() && !(personal && local.exclude);
    let embedding;
    try { if (setup) embedding = this.search.config(state.endpoint); } catch { /* keyword only */ }
    const approved = !!state.meaning && embedding?.grant === state.meaning;
    let probes = 32;
    const row = await win.showQuickPick([
      { label: (on ? "Turn off " : "Turn on ") + (personal ? "personal memory" : "project memory") + (on ? "" : "…"), action: "toggle",
        detail: on ? "Keep entries. Stop learning, recall and review at this level." :
          personal ? "Use preferences across trusted projects and folders in this profile." : "Share relevant memories with this folder's coding model." },
      ...(state.reviewModel || canSetup() ? [{ label: state.reviewModel ? "Turn off Assist review" : "Set up unbilled Assist review…", action: "review",
        detail: state.reviewModel ? "Confirmed model · " + state.reviewModel +
          (pausedByProject ? " · Paused here because project review uses " + local.reviewModel : "") :
          "Optional review of recent user decisions and memories every five turns" }] : []),
      { label: "How automatic memory works", action: "help" },
      ...(personal && on ? [{ label: local.exclude ? "Allow personal memory here" : "Pause personal memory here",
        action: "pause", detail: scope.root }] : []),
      ...(setup || state.meaning ? [{ action: "meaning", label: state.meaning ? "Turn off meaning search" : "Set up meaning search…",
        detail: approved ? embedding?.model + " · Up to 32 new or changed entries per question. Turn off and on to rebuild." :
          state.meaning ? "Paused · Check the gateway, model and memory settings. Turn off and on to change model." :
          embedding ? "Optional · Send questions and this list’s text to " + embedding.model + " at " + embedding.origin :
            "Keywords only · Check Settings → Docs / RAG → Embeddings model and organization policy." }] : []),
      ...state.damaged.map(ref => ({ label: "Unreadable memory · Forget…", action: "damaged", ref })),
      ...state.facts.map(fact => {
        const status = fact.source && (probes-- > 0 ? freshness(scope, fact.source, this.ui.dirty()) : "Open to check");
        return { label: fact.topic + " · " + fact.text, action: fact.topic, fact,
          detail: (personal ? "Personal preference" : fact.kind) + (fact.pinned ? " · edited by you" : "") +
            " · " + new Date(fact.updated).toLocaleDateString() + (fact.source ? " · " + status + " · " + fact.source.file : "") };
      }),
    ], { title, placeHolder: "Search memories to inspect, correct or forget (" + state.facts.length + ")", matchOnDetail: true });
    if (!row) return;
    current();
    if (!("fact" in row) && row.action === "pause") {
      local.exclude = !local.exclude;
      local.grant = crypto.randomUUID();
      local.turns = 0;
      delete local.reviewed;
      this.cancel();
      this.recent.delete(scope.key);
      this.write(scope, local);
      return;
    }
    /** @type {import("./memory-store.js").Change|undefined} */
    let edit;
    if ("ref" in row) {
      if (await win.showWarningMessage("Forget this unreadable memory?", { modal: true, detail: title }, "Forget") !== "Forget") return;
      edit = { old: row.ref };
    } else if ("fact" in row) {
      const fact = row.fact;
      const details = [title, fact.text, new Date(fact.updated).toLocaleString()];
      if (fact.source) details.push(fact.source.file + ":" + fact.source.line + " · " + freshness(scope, fact.source, this.ui.dirty()));
      const action = await win.showInformationMessage(fact.topic, { modal: true, detail: details.join("\n\n") },
        "Correct", ...(fact.source ? ["Open source"] : []), "Forget");
      current();
      if (action === "Open source" && fact.source) {
        const source = fact.source;
        if (freshness(scope, source, this.ui.dirty()) === "Unavailable") throw new KnowledgeError("Source unavailable.");
        const line = source.line - 1;
        return void await win.showTextDocument(this.ui.api.Uri.file(path.join(scope.folder, source.file)),
          { selection: new this.ui.api.Range(line, 0, line, 0) });
      }
      if (action === "Correct") {
        const text = await win.showInputBox({ value: fact.text, title: "Correct " + fact.topic,
          prompt: title + " · Protected from automatic changes. Keep private details out.",
          validateInput: value => issue(value) || (personal && /[\\/]/.test(value) ? "Keep local paths out of personal memory." : null) });
        if (!text?.trim()) return;
        if (fact.source) {
          current();
          const source = snapshot(scope, path.join(scope.folder, fact.source.file), fact.source.line, this.ui.dirty());
          if (source.hash !== fact.source.hash) {
            if (await win.showWarningMessage("Does the saved file support your correction?", { modal: true,
              detail: source.file + "\n\n" + text.trim() }, "Refresh link") !== "Refresh link") return;
            this.ui.checkSource(scope, source);
            fact.source = source;
          }
        }
        edit = { old: fact, next: { ...fact, text: text.trim(), pinned: true, updated: Date.now() } };
      } else if (action === "Forget") edit = { old: fact };
      else return;
    } else if (row.action === "help") {
      return void await win.showInformationMessage("Automatic memory", { modal: true, detail:
        "Project memory keeps decisions and saved-file findings here. The coding model can update or retire one obsolete item with evidence. Your edits are protected. Personal memory can save a short preference you type and share it across trusted projects in your profile. Pause it for this folder or turn it off everywhere. Up to three matches go to your gateway. Written rules come first, then project exceptions. Private notes still require Attach and Send.\n\nKeywords work locally. Meaning search is a separate choice per level and can cost tokens. Select the memory chip on a question for matches and reasons.\n\nAssist review is optional at each level. Every five eligible turns here, one confirmed model can receive up to five user sentences and six memories. Choose the same reviewer to combine levels. Different choices run project review only.\n\nForget removes the local memory. It cannot retract earlier requests, quoted replies or history. A future turn can learn the fact again. See Guide for limits." });
    } else if (row.action === "toggle" && on) {
      state.endpoint = state.reviewModel = "";
      delete state.meaning;
    } else if (row.action === "meaning") {
      if (state.meaning) delete state.meaning;
      else {
        if (!embedding) throw new KnowledgeError("Check the gateway, Embeddings model in Settings → Docs / RAG and organization policy.");
        if (await win.showWarningMessage("Search this memory by meaning?", { modal: true,
          detail: title + "\n\n" + embedding.model + " at " + embedding.origin +
            " will receive up to 2,000 characters of each eligible question" +
            (personal ? " across trusted projects and folders in this profile" : " here") +
            " and up to 32 missing or changed memory texts total per question as the index builds over multiple turns. Each batch can cost tokens. Both levels may share one request if separately enabled. No manual notes, attachments or history.\n\nEmbeddings can cost tokens even with an unbilled Assist model. They share the docs budget. Local gateways normally bypass it. Vectors stay local. Turn off to clear them and keep keyword matching." },
          "Enable meaning") !== "Enable meaning") return;
        if (!canSetup() || this.search.config(state.endpoint)?.grant !== embedding.grant ||
            (personal && this.read(scope).rev !== local.rev)) throw new KnowledgeError(CHANGED);
        state.meaning = embedding.grant;
        this.search.retry.at = 0;
      }
    } else if (row.action === "review" && state.reviewModel) {
      state.reviewModel = "";
    } else {
      const { endpoint, origin } = this.route(p.chat);
      if (!on) {
        const answer = await win.showWarningMessage(personal ? "Enable personal memory across projects?" : "Enable project memory here?", { modal: true,
          detail: (personal ? "In this VS Code profile, the coding model can automatically save or correct a preference using your first sentence verbatim. An explicit cross-project reversal can remove a preference. Relevant preferences travel to other trusted local projects and folders, including new ones. You can pause sharing in individual folders." :
            scope.root + "\n\nThe coding model can save, correct or retire project decisions and file findings here.") +
            "\n\nStored locally in plain text. Relevant memories at this level, including existing ones, go automatically to chat models at " + origin +
            ". Replies can quote them. Keep sensitive information out. Manual notes stay separate. Read-only mode pauses memory. Assist review and meaning search at this level start off." }, "Enable");
        if (answer !== "Enable") return;
        state.endpoint = endpoint;
      } else {
        if (!canSetup()) throw new KnowledgeError("Review needs writable memory on the enabled gateway.");
        const ids = this.candidates();
        if (!ids.length) throw new KnowledgeError("No listed Assist model available. Check Settings and refresh the model list.");
        const id = await win.showQuickPick(ids, { title: "Choose an unbilled Assist model at " + origin });
        if (!id || await win.showWarningMessage("Confirm this model is unbilled", { modal: true,
          detail: title + "\n\nEvery five eligible turns per folder, " + id + " at " + origin +
            " can receive up to five new first sentences (240 characters each) and six memories. " +
            (personal ? "Review covers personal preferences across trusted projects and folders. " : "Review covers decisions and findings here. ") +
            "It may save a sentence verbatim, correct or consolidate. The same reviewer combines both levels if separately enabled. Different choices run project review only. No attachments, manual notes or tools. Keep sensitive details out. Solder cannot verify pricing. No fallback." }, "Confirm unbilled") !== "Confirm unbilled") return;
        if (!this.candidates().includes(id)) throw new KnowledgeError(CHANGED);
        state.reviewModel = id;
      }
      if (state.endpoint !== this.route(p.chat).endpoint) throw new KnowledgeError(CHANGED);
      state.grant = crypto.randomUUID(); // Re-enabling the same settings is a new consent.
    }
    current();
    this.cancel();
    this.recent.delete(scope.key);
    this.write(target, state, edit);
  }

  /** @param {number} index */
  async inspect(index) {
    const p = this.panel;
    if (!Number.isInteger(index) || p.syncChat() === "gone") return;
    const receipt = p.chat.messages[index]?.meta?.recall;
    if (!receipt || !Array.isArray(receipt.matches)) return;
    const details = [receipt.mode, receipt.change].filter(Boolean);
    try {
      const scope = this.ui.choices(p.chat, true).find(s => s.binding === receipt.binding);
      if (!scope || p.settings().readOnly) throw new KnowledgeError(CHANGED);
      const { endpoint } = this.route(p.chat);
      const local = this.read(scope);
      const items = receipt.matches.slice(0, 3);
      if (receipt.saved) items.push(receipt.saved);
      const profile = !local.exclude && items.some((/** @type {any} */ m) => m.personal) ? this.read(PROFILE) : undefined;
      for (const match of items) {
        const state = match.personal ? profile : local;
        const fact = state?.endpoint === endpoint && state.facts.find(f => f.rev === match.version);
        const text = fact && (!fact.source || freshness(scope, fact.source, this.ui.dirty()) === "Unchanged")
          ? fact.topic + "\n" + fact.text : "Changed or unavailable";
        details.push((match.personal ? "Personal" : "Project") + " · " + match.reason + "\n" + text);
      }
      if (!receipt.matches.length) details.push("No memories selected.");
    } catch { details.push("Memory unavailable in this scope."); }
    await this.ui.api.window.showInformationMessage("Memory matches for this question", { modal: true, detail: details.join("\n\n") });
  }

  /** @param {any} run @param {string} question */
  start(run, question) {
    try {
      if (!fs.existsSync(this.ui.store.file) || run.readOnly || this.panel.settings().readOnly ||
          run.chat.messages.some((/** @type {any} */ m) => m.meta?.personalNote)) return;
      const scopes = this.ui.choices(run.chat, true);
      if (scopes.length !== 1) return;
      const scope = scopes[0], route = this.route(run.chat);
      const { state, profile } = this.ui.store.withDB(db => {
        const state = this.read(scope, db, route.endpoint);
        return { state, profile: state.exclude ? undefined : this.read(PROFILE, db, route.endpoint) };
      });
      const project = state.endpoint === route.endpoint;
      const personal = profile?.endpoint === route.endpoint ? profile : undefined;
      if (project || personal) return new MemoryTurn(this, run, scope, state, route.recipient, question, project, personal);
    } catch { return; } // Optional, including on hosts without SQLite.
  }

  cancel() {
    this.pending?.abort();
    this.pending = undefined;
  }

  /** One idle attempt per five successful turns. The fifth checkpoint claims
   * the work across windows. No transcript, tools, session, retry or fallback.
   * @param {MemoryTurn} turn @param {string} before @param {Fact} [saved] */
  schedule(turn, before, saved) {
    const { state, scope, run } = turn;
    if (!turn.reviewer) return;
    const prior = this.recent.get(scope.key);
    this.recent.delete(scope.key);
    let entries = prior?.rev === before && Math.floor((prior.turns - 1) / 5) === Math.floor((state.turns - 1) / 5) ? prior.entries : [];
    if (saved) {
      const { text, topic } = saved;
      entries = entries.filter(e => e.text.toLowerCase() !== text.toLowerCase());
      for (const entry of entries) entry.newer.push(topic);
    } else if (turn.evidence) entries.unshift(turn.evidence);
    if (state.turns % 5) {
      if (this.recent.size >= 8) this.recent.delete(this.recent.keys().next().value ?? "");
      if (entries.length) this.recent.set(scope.key, { rev: turn.revision(), turns: state.turns, entries });
      return;
    }
    if ((!entries.length && turn.reviewFacts().length < 2) || this.pending || this.panel.chat !== run.chat) return;
    const controller = this.pending = new AbortController();
    const timer = setTimeout(() => {
      const deadline = setTimeout(() => controller.abort(), 15000);
      this.review(turn, entries, controller.signal).catch(() => {}).finally(() => {
        clearTimeout(deadline);
        if (this.pending === controller) this.pending = undefined;
      });
    }, 1500);
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  /** @param {Candidate} entry */
  eligible(entry) {
    const p = this.panel, chat = p.store.held(entry.id);
    const message = chat?.messages[entry.index];
    return message?.role === "user" && !message.meta?.personalNote && !message.meta?.attachments?.length
      && typeof message.meta?.typed === "string" && digest(message.meta.typed) === entry.hash
      && !p.store.removed.has(entry.id) && !p.store.changedElsewhere(entry.id)
      && this.ui.choices(chat, true).some(s => s.binding === entry.binding);
  }

  /** @param {MemoryTurn} turn @param {Candidate[]} entries @param {AbortSignal} signal */
  async review(turn, entries, signal) {
    const { state, run, reviewer: model } = turn, p = this.panel;
    const usable = entries.filter(e => this.eligible(e));
    const decisions = usable.map(e => e.text);
    const others = [...new Set(usable.map(e => e.id))].filter(id => id !== run.id);
    const words = terms(decisions.join(" "));
    const pool = turn.reviewFacts().filter(f => !f.pinned).sort((a, b) => b.updated - a.updated);
    const ranked = pool
      .map(f => ({ f, hits: overlap(words, f.text).length })).sort((a, b) => b.hits - a.hits);
    const facts = [];
    const fresh = turn.checkSources();
    for (const { f } of ranked) {
      if (fresh(f)) facts.push(f);
      if (facts.length === 6) break;
    }
    facts.sort((a, b) => pool.indexOf(a) - pool.indexOf(b));
    if (!decisions.length && facts.length < 2) return;
    turn.reviewing = facts;
    const guard = () => {
      if (signal.aborted || p.runs.size || p.chat !== run.chat || !turn.current(true) || !this.candidates().includes(model)
          || usable.some(e => !this.eligible(e)) || others.some(id => !p.store.currentOnDisk(id))) throw new KnowledgeError(CHANGED);
    };
    guard();
    const payload = JSON.stringify({
      candidates: usable.map(({ text, personal }, i) => ({ number: i + 1, text, ...(personal ? { personal: true } : {}) })),
      memories: facts.map((fact, i) => ({ number: i + 1, ...describe(fact, turn.isPersonal(fact)) })),
    });
    const fingerprint = digest(payload);
    if (state.reviewed === fingerprint) return;
    const content = TEXTS.reviewMemory + "\n" + payload;
    const reply = await p.replyFor(null, { model, assist: true, stream: false, background: true, signal,
      messages: [{ role: "user", content }], beforeSend: guard });
    guard();
    if (reply.calls?.length || !/^(?:stop|end_turn|completed)$/.test(reply.finishReason)) return;
    if (reply.content.trim() === "NONE") {
      state.reviewed = fingerprint;
      turn.commit(true);
      return;
    }
    const personal = /^PERSONAL ([1-5]) ([a-z][a-z0-9-]{1,47})$/.exec(reply.content.trim());
    if (personal) {
      const entry = usable[Number(personal[1]) - 1];
      if (entry?.personal && turn.reviewPersonal && turn.savePreference(entry, personal[2], facts))
        turn.commit(true);
      return;
    }
    const save = /^SAVE ([1-5]) ([a-z][a-z0-9-]{2,47})$/.exec(reply.content.trim());
    if (save) {
      const index = Number(save[1]) - 1, text = decisions[index], topic = save[2];
      if (!text || !turn.reviewProject || usable[index].personal) return;
      const fact = { topic, kind: "Decision", text, source: null, updated: Date.now() };
      const previous = state.facts.find(f => f.topic === topic);
      const tokens = terms(text);
      const related = (/** @type {string} */ other) => overlap(tokens, other).length >= 2;
      if (!valid(fact)) return;
      // Shared vocabulary alone cannot identify a decision. Only the matching
      // topic can be replaced, and a newer foreground correction wins.
      if (previous && (previous.kind !== "Decision" || !facts.includes(previous) ||
          usable[index].newer.includes(topic) || previous.updated > usable[index].started || !related(previous.text))) return;
      if (state.facts.some(f => f.text.toLowerCase() === text.toLowerCase() ||
          (f.pinned && f.kind === "Decision" && protects(f, text)))) return;
      turn.stage(false, previous, fact);
      turn.commit(true);
      return;
    }
    const match = /^DROP ([1-6]) KEEP ([1-6])$/.exec(reply.content.trim());
    if (!match || match[1] <= match[2]) return;
    const older = facts[Number(match[1]) - 1], newer = facts[Number(match[2]) - 1];
    if (!older || !newer || older.kind !== newer.kind || older.source?.file !== newer.source?.file ||
        overlap(terms(older.text), newer.text).length < 2) return;
    if (turn.isPersonal(older) !== turn.isPersonal(newer)) return;
    const target = turn.isPersonal(older) ? turn.profile : state;
    if (!target) return;
    turn.stage(target !== state, older);
    turn.commit(true);
  }
}

class MemoryTurn {
  /** @param {ProjectMemory} owner @param {any} run @param {Scope} scope @param {State} state @param {string} recipient @param {string} question
   * @param {boolean} project @param {State} [profile] */
  constructor(owner, run, scope, state, recipient, question, project = true, profile) {
    this.owner = owner;
    this.run = run;
    this.scope = scope;
    this.state = state;
    this.recipient = recipient;
    this.client = owner.panel.client();
    this.words = terms(question.slice(0, 4000));
    // Windows can qualify PowerShell. Keep both for multi-word matches,
    // but don't let the platform alone recall a rule or override the version.
    const lookup = new Set(this.words);
    if (lookup.has("powershell")) lookup.delete("windows");
    this.project = project;
    this.profile = profile;
    this.preferences = new Set(profile?.facts);
    /** @type {Fact[]|undefined} */
    this.reviewing = undefined;
    /** @type {{personal:boolean, old?:Fact, next?:Fact}|undefined} */
    this.edit = undefined;
    /** @type {{fact:Fact, source:Source, shown:string, output:string}|undefined} */
    this.stale = undefined;
    this.reviewProject = project && !!state.reviewModel;
    this.reviewer = this.reviewProject ? state.reviewModel : profile?.reviewModel || "";
    this.reviewPersonal = !!this.reviewer && profile?.reviewModel === this.reviewer;
    const text = profile || this.reviewer ? candidate(question) : "";
    const personal = !!profile && !!text && preference(text);
    this.optOut = NO_SAVE.test(question);
    this.learning = this.optOut ? "" : [project && TEXTS.learn, personal && TEXTS.learnPersonal].filter(Boolean).join("\n");
    /** @type {Candidate|null} */
    this.input = text ? { id: run.id, binding: scope.binding, index: run.chat.messages.length, hash: digest(question), text, personal, started: Date.now(), newer: [] } : null;
    this.evidence = (personal ? this.reviewPersonal : this.reviewProject) ? this.input : null;
    /** @type {Map<string,Source>} */
    this.sources = new Map();
    this.proposal = "";
    this.done = false;
    this.continued = false;
    this.question = question;
    this.lookup = lookup;
    this.recent = run.chat.messages.slice(-6).filter((/** @type {any} */ m) => m.role === "assistant")
      .map((/** @type {any} */ m) => m.content.slice(-4000)).join("\n");
    /** @type {Fact[]} */
    this.relevant = [];
    /** @type {Fact[]} */
    this.matches = [];
    this.meaning = "";
    this.reasons = new Map();
    if (!project) return;
    // Link only what the parent actually read, including a check against a
    // stale editor buffer. Never fingerprint a later version at answer time.
    run.tools.observeRead = (/** @type {string} */ full, /** @type {string} */ shown, /** @type {number} */ start, /** @type {string} */ text, /** @type {string} */ output) => {
      this.sources.delete(shown);
      if (this.stale?.shown === shown) this.stale = undefined;
      try {
        if (this.sources.size >= 12 || text.length > 2 * 1024 * 1024) return;
        const source = snapshot(scope, full, start, owner.ui.dirty(), text);
        this.sources.set(shown, source);
        if (!this.optOut && !this.stale && this.matches.length < 3) {
          const outdated = (/** @type {Fact} */ f) => !f.pinned && f.source?.file === source.file && f.source.hash !== source.hash;
          const fact = this.relevant.find(outdated) || this.state.facts.find(outdated);
          if (fact) this.stale = { fact, source, shown, output };
        }
      } catch { /* unavailable evidence */ }
    };
  }

  revision() { return [this.state.rev, this.state.epoch, this.profile?.rev, this.profile?.epoch].join(":"); }

  /** @param {Fact} fact */
  isPersonal(fact) { return this.preferences.has(fact); }

  reviewFacts() {
    return [...(this.reviewProject ? this.state.facts : []), ...(this.reviewPersonal && this.profile ? this.profile.facts : [])];
  }

  /** @param {AbortSignal} signal */
  async recall(signal) {
    const { profile, owner, state, question, project } = this;
    let mode = "Keywords";
    let scores;
    try {
      if ((project && state.meaning) || profile?.meaning) {
        const endpoint = project ? state.endpoint : profile?.endpoint || "";
        const config = owner.search.config(endpoint);
        const useProject = config && project && state.meaning === config.grant;
        const useProfile = config && profile?.meaning === config.grant;
        if (!config || (!useProject && !useProfile)) mode += " · check model and consent";
        else if (this.optOut || privateData(question) || /\b(?:private|confidential|sensitive|credential|token|pin)\b/i.test(question) ||
            !this.words.size || /^(?:yes|thanks|okay|continue|go ahead)[.! ]*$/i.test(question)) mode += " · question skipped for meaning";
        else {
          const facts = [...(useProject ? state.facts : []), ...(useProfile && profile ? profile.facts : [])];
          if (!facts.length) mode += " · nothing to index";
          else {
            const entries = facts.map(f => ({ scope: this.isPersonal(f) ? PROFILE.key : this.scope.key, fact: f }));
            const result = await owner.search.match(question, entries, config, signal, (batch, db) =>
              db ? !!this.check(db, batch) :
                this.current(false, batch) && owner.panel.store.currentOnDisk(this.run.id) && owner.search.config(endpoint)?.grant === config.grant,
              this.checkSources());
            if (typeof result === "string") mode += " · " + result;
            else {
              scores = new Map(facts.map(f => [f, result.scores.get(f.text) || 0]));
              this.meaning = config.grant;
              mode += " + meaning (" + [useProject && "project", useProfile && "personal"].filter(Boolean).join(", ") + ") · " +
                (result.indexed ? result.indexed + " indexed" : "index reused") +
                (result.pending ? " · building index" : "") + " · " + (result.estimated ? "~" : "") + result.tokens + " embedding tokens";
            }
          }
        }
      }
    } catch { mode += " · embeddings unavailable"; }
    try {
      if (!signal.aborted && this.current()) this.rank(scores);
    } catch { this.matches = []; }
    // Resolve exact versions on demand. No question, excerpt or vector in the receipt.
    const matches = this.matches.map(f => ({ personal: this.isPersonal(f), version: f.rev, reason: this.reasons.get(f) }));
    this.receipt = { binding: this.scope.binding, mode, matches, change: "", saved: /** @type {typeof matches[number]|undefined} */ (undefined) };
    return this.receipt;
  }

  /** Lexical anchors outrank meaning alone. Use the latter only above the model's floor.
   * @param {Map<Fact, number>} [scores] */
  rank(scores) {
    const { profile, lookup, question } = this;
    const identifiers = (/** @type {string} */ s) => (s.match(/[a-z0-9_]+(?:[-.][a-z0-9_]+)*/gi) || [])
      .filter(t => t.length >= 3 && (/\d|_|[a-z][A-Z]/.test(t) || /^[A-Z]{3,}$/.test(t))).map(t => t.toLowerCase());
    const exact = new Set(identifiers(question.slice(0, 4000)));
    const score = (/** @type {Fact} */ fact, /** @type {number} */ lexical) => {
      const similarity = scores?.get(fact) || 0;
      const named = exact.size && identifiers(fact.topic + " " + fact.text).some(t => exact.has(t));
      this.reasons.set(fact, [named ? "exact identifier" : lexical ? "keywords" : "", similarity ? "meaning " + similarity.toFixed(2) : ""].filter(Boolean).join(" + "));
      return { fact, lexical: (named ? 100 : 0) + lexical, similarity,
        decision: fact.kind === "Decision" && !this.isPersonal(fact) };
    };
    // A perfect cosine is still a meaning match. Compare keyword strength
    // separately so a preference cannot crowd out a comparable project decision.
    /** @param {ReturnType<typeof score>} a @param {ReturnType<typeof score>} b */
    const compare = (a, b) => b.lexical - a.lexical || Number(b.decision) - Number(a.decision) || b.similarity - a.similarity || b.fact.updated - a.fact.updated;
    const preferences = (profile?.facts || []).map(fact => {
      const words = subjects(fact.text);
      if (words.has("powershell")) words.delete("windows");
      const hits = [...words].filter(t => lookup.has(t));
      const match = score(fact, hits.length >= 2 || hits.some(t => t.length >= 4) ? hits.length : 0);
      // For a paraphrase, compare the recalled subject itself against instructions and local decisions.
      return { ...match, hits: match.similarity ? [...words] : hits };
    }).filter(m => m.lexical || m.similarity);
    const shared = new Set(preferences.flatMap(m => m.hits));
    const topics = new Set(preferences.map(p => p.fact.topic));
    const ranked = (this.project ? this.state.facts : []).map(fact => {
      const words = fact.topic + " " + fact.text;
      const hits = overlap(this.words, words);
      const named = hits.some(t => lookup.has(t) && t.length >= 5 && fact.topic.split("-").includes(t));
      const exception = fact.kind === "Decision" && (overlap(shared, words).length || topics.has(fact.topic));
      return score(fact, hits.length >= 2 || named ? hits.length : exception ? 1 : 0);
    }).filter(m => m.lexical || m.similarity).sort(compare);
    this.relevant = ranked.map(m => m.fact);
    if (preferences.length) {
      const chat = this.run.chat;
      const explicit = this.owner.panel.promptContext({ ...chat, agentsSeen: [...(chat.agentsSeen || [])] }, true);
      const rules = subjects([explicit.rules, ...(explicit.instructions || []).map(i => i.text)].join("\n"));
      const decisions = ranked.map(m => m.fact).filter(m => m.kind === "Decision");
      const exceptions = new Set(decisions.map(f => f.topic));
      const local = terms(decisions.map(m => m.topic + " " + m.text).join(" "));
      for (const pref of preferences) {
        if (!pref.hits.some(t => rules.has(t) || local.has(t)) && !exceptions.has(pref.fact.topic)) ranked.push(pref);
      }
      ranked.sort(compare);
    }
    const seen = (question + "\n" + this.recent).toLowerCase();
    this.matches = [];
    const fresh = this.checkSources();
    for (const { fact: f } of ranked) {
      if (seen.includes(f.text.toLowerCase()) || !fresh(f)) continue;
      if (this.matches.some(m => m.topic === f.topic || m.text.toLowerCase() === f.text.toLowerCase())) continue;
      this.matches.push(f);
      if (this.matches.length === 3) break;
    }
  }

  // Memoize only within one synchronous selection or validation. Every
  // dispatch and late response starts over, including editor checks.
  checkSources(limit = 32) {
    const checked = new Map();
    return (/** @type {Fact} */ fact) => {
      if (!fact.source) return true;
      const key = fact.source.hash + fact.source.file;
      if (!checked.has(key)) checked.set(key, limit-- > 0 && this.fresh(fact));
      return checked.get(key);
    };
  }

  /** @param {Fact} fact */
  fresh(fact) {
    return !fact.source || freshness(this.scope, fact.source, this.owner.ui.dirty()) === "Unchanged";
  }

  /** @param {import("node:sqlite").DatabaseSync} db @param {Fact[]} used */
  check(db, used) {
    const { scope, state, profile } = this;
    const local = rows.head(db, scope.key);
    const personal = profile && rows.head(db, PROFILE.key);
    if (local.rev !== state.rev || profile?.rev !== personal?.rev ||
        !rows.unchanged(db, scope.key, used.filter(f => !this.isPersonal(f))) ||
        !rows.unchanged(db, PROFILE.key, used.filter(f => this.isPersonal(f)))) throw new KnowledgeError(CHANGED);
    return { local, personal };
  }

  /** @param {Fact[]} [extra] */
  current(review = false, extra = []) {
    try {
      const p = this.owner.panel, chat = this.run.chat;
      if (this.meaning && this.owner.search.config(this.project ? this.state.endpoint : this.profile?.endpoint || "")?.grant !== this.meaning) return false;
      if (p.settings().readOnly || this.client !== p.client() || this.owner.route(chat).recipient !== this.recipient ||
          p.store.removed.has(chat.id) || p.store.changedElsewhere(chat.id) || (review && !p.store.currentOnDisk(chat.id)) ||
          !this.owner.ui.choices(chat, true).some(s => s.binding === this.scope.binding)) return false;
      const used = [...(this.reviewing ?? this.matches), ...extra];
      if (!used.every(this.checkSources(used.length))) return false;
      if (!review && this.stale) {
        if (freshness(this.scope, this.stale.source, this.owner.ui.dirty()) !== "Unchanged") return false;
        used.push(this.stale.fact);
      }
      const { local, personal } = this.owner.ui.store.withDB(db => this.check(db, used));
      return !review || (this.state.epoch === local.epoch && this.profile?.epoch === personal?.epoch &&
        Math.floor(local.turns / 5) === Math.floor(this.state.turns / 5));
    } catch { return false; }
  }

  /** Stage just one row. Recheck its revision under the same lock as the clock.
   * @param {boolean} personal @param {Fact|undefined} old @param {Fact} [next] */
  stage(personal, old, next) {
    this.edit = { personal, old, next };
    return next || old;
  }

  commit(review = false) {
    const { owner, scope, state, profile, edit } = this;
    owner.ui.store.withDB(db => {
      db.exec("BEGIN IMMEDIATE");
      const used = this.reviewing ?? (this.stale ? [...this.matches, this.stale.fact] : this.matches);
      const { local, personal } = this.check(db, used);
      if (review && (state.epoch !== local.epoch || profile?.epoch !== personal?.epoch ||
          Math.floor(local.turns / 5) !== Math.floor(state.turns / 5))) throw new KnowledgeError(CHANGED);
      if (edit) {
        const target = edit.personal ? personal : local;
        const key = edit.personal ? PROFILE.key : scope.key;
        if (!target || (!edit.old && target.epoch !== (edit.personal ? profile : state)?.epoch)) throw new KnowledgeError(CHANGED);
        rows.change(db, key, edit);
        if (!edit.next) {
          target.epoch++;
          if (edit.personal) rows.clock(db, key, target);
        }
      }
      if (!review && this.reviewer) {
        const cycle = this.reviewPersonal ? profile?.grant : undefined;
        if (local.cycle !== cycle) {
          local.turns = 0;
          delete local.reviewed;
        }
        local.cycle = cycle;
        local.turns++;
      }
      if (review && !edit) local.reviewed = state.reviewed;
      if (this.reviewer || !edit?.next) rows.clock(db, scope.key, local);
      db.exec("COMMIT");
      state.turns = local.turns;
      state.reviewed = local.reviewed;
      state.epoch = local.epoch;
      if (profile && personal) profile.epoch = personal.epoch;
    });
    if (edit) {
      const target = edit.personal && profile ? profile : state;
      target.facts = target.facts.filter(f => f !== edit.old);
      if (edit.next) {
        target.facts.unshift(edit.next);
        if (edit.personal) this.preferences.add(edit.next);
      }
      this.edit = undefined;
    }
  }

  /** @param {string} context */
  key(context) { return digest(JSON.stringify([this.scope.binding, this.recipient, this.state.grant, this.profile?.grant, context])); }

  // Never carry an Assist session holding retired evidence into a new request.
  context() {
    if (!this.current()) return "";
    /** @type {(ReturnType<typeof describe> & {path?:string})[]} */
    const context = this.matches.map(f => describe(f, this.isPersonal(f)));
    if (this.stale) context.push({ ...describe(this.stale.fact, false), kind: "Outdated finding", path: this.stale.shown });
    return (context.length ? TEXTS.memory + "\n" + JSON.stringify(context) + "\n" : "") + this.learning;
  }

  /** A wire-only suffix on the latest user message. No mutation of stored
   * history, Assist's sent copy, prefix, summaries or worker requests.
   * @param {any} request @param {string} context */
  prepare(request, context) {
    this.proposal = "";
    if (!context) return request;
    if (this.stale && this.receipt && !this.receipt.mode.includes("outdated finding"))
      this.receipt.mode += " · outdated finding supplied for verification after reading its source";
    const messages = request.messages.slice();
    const i = messages.findLastIndex((/** @type {any} */ m) => m.role === "user");
    const m = messages[i];
    const suffix = request.session ? (this.continued ? "" : this.learning) : context;
    if (suffix) {
      const extra = "\n\n" + suffix;
      messages[i] = { ...m, content: Array.isArray(m.content) ? [...m.content, { type: "text", text: extra }] : m.content + extra };
    }
    return { ...request, messages, beforeSend: () => {
      if (context === this.learning ? !this.current()
        : this.context() !== context || !this.owner.panel.store.currentOnDisk(this.run.id)) throw new KnowledgeError(CHANGED);
      request.beforeSend?.();
    } };
  }

  /** Hide a trailer even when its marker straddles streaming chunks.
   * Ordinary text held at a boundary appears with the next chunk or final render. */
  stream() {
    const marker = "\nSOLDER_MEMORY|";
    let pending = "", hidden = false;
    return (/** @type {string} */ chunk) => {
      if (hidden) return "";
      const text = pending + chunk;
      const at = text.indexOf(marker);
      if (at >= 0) { hidden = true; return text.slice(0, at); }
      const start = text.lastIndexOf("\n");
      pending = start >= 0 && marker.startsWith(text.slice(start)) ? text.slice(start) : "";
      return text.slice(0, text.length - pending.length);
    };
  }

  /** @param {any} reply */
  extract(reply) {
    this.continued = true;
    const content = String(reply.content || "");
    const at = content.lastIndexOf("\nSOLDER_MEMORY|");
    if (at <= 0 || reply.calls?.length || !content.slice(0, at).trim()) return reply;
    const last = content.slice(at + 1).trimEnd();
    if (last.includes("\n")) return reply;
    if (!reply.finishReason || /^(?:stop|end_turn|stop_sequence|eos_token|eos|completed|complete|end_of_sequence)$/.test(reply.finishReason))
      this.proposal = last;
    return { ...reply, content: content.slice(0, at).trimEnd() };
  }

  /** Only user words cross projects, even for the topic. An existing
   * preference can be corrected by topic if the new sentence still overlaps.
   * @param {Candidate} entry @param {string} proposed @param {Fact[]} visible */
  savePreference(entry, proposed, visible) {
    const { text, newer } = entry;
    if (!this.profile || !preference(text) || !/^[a-z][a-z0-9-]{1,47}$/.test(proposed)) return;
    const { facts } = this.profile, words = subjects(text);
    const related = (/** @type {Fact} */ f) => overlap(words, f.text).length > 0;
    const grounded = TOPIC.test(proposed) && proposed.split("-").every(word => words.has(word));
    const topic = grounded || facts.some(f => f.topic === proposed) ? proposed :
      [...words].filter(word => /^[a-z]+$/.test(word)).slice(0, 3).join("-").slice(0, 48);
    const previous = facts.find(f => f.topic === topic);
    const fact = { topic, kind: "Decision", text, source: null, updated: Date.now() };
    if (!valid(fact) || newer.includes(topic) ||
        (previous && (previous.pinned || previous.updated > entry.started || !visible.includes(previous) || !related(previous))) ||
        facts.some(f => f.text.toLowerCase() === text.toLowerCase() ||
          (f.pinned && protects(f, text)))) return;
    return this.stage(true, previous, fact);
  }

  learn() {
    const fields = this.proposal.split("|");
    const [, kind, topic, text, file] = fields;
    if (kind === "Remove" || kind === "RemovePersonal") {
      const personal = kind === "RemovePersonal";
      if (personal ? !this.input?.personal || !GENERAL.test(this.input.text) || !this.owner.eligible(this.input) : !this.project) return;
      const old = this.matches.find(f => f.topic === topic && this.isPersonal(f) === personal) ||
        (!personal && this.stale?.fact.topic === topic ? this.stale.fact : undefined);
      if (!old || old.pinned) return;
      if (fields.length === 3) {
        if (/["“”‘\x60]|(?:^|\s)'/.test(this.question) || !reversal(old, this.question)) return;
      } else {
        // Also check the containing read_file line. A literal substring
        // can omit a negation, an attribution or a question mark.
        if (fields.length !== 4 || this.stale?.fact !== old || !reversal(old, text) ||
            !this.stale.output.split("\n").some(line => line.includes(text) &&
              reversal(old, line.replace(/^\d+\t\s*(?:(?:\/\/|#)\s*)?/, "")))) return;
      }
      return this.stage(personal, old);
    }
    if (kind === "Personal") {
      if (fields.length !== 3 || !this.input?.personal || !this.owner.eligible(this.input)) return;
      return this.savePreference(this.input, topic, this.matches);
    }
    if (!this.project) return;
    const source = file ? this.sources.get(file) : null;
    if (fields.length !== (kind === "Finding" ? 5 : 4) || (file && !source) || !text?.trim()) return;
    const fact = { topic, kind, text: text.trim(), source: source || null, updated: Date.now() };
    if (!valid(fact) || !this.fresh(fact) || (kind === "Decision" && !overlap(this.words, text).length)
        || UNCERTAIN.test(text)) return;
    const { facts } = this.state;
    const previous = facts.find(f => f.topic === topic) || (source && facts.find(f =>
      f.source?.file === source.file && f.text.toLowerCase() === fact.text.toLowerCase()));
    if (previous && (previous.pinned || previous.kind !== kind || (previous.text === fact.text && previous.source?.hash === source?.hash) ||
        (source ? previous.source?.file !== source.file : !this.relevant.includes(previous)))) return;
    if (facts.some(f => f !== previous && f.text.toLowerCase() === fact.text.toLowerCase())) return;
    if (previous) fact.topic = previous.topic;
    return this.stage(false, previous, fact);
  }

  finish() {
    if (!this.done || !this.receipt) return;
    const proposed = this.proposal && !this.optOut;
    try {
      if (!this.current() || !this.owner.panel.store.currentOnDisk(this.run.id)) throw new KnowledgeError(CHANGED);
      let saved;
      if (proposed) {
        try { saved = this.learn(); } catch { /* reject malformed suggestions */ }
      }
      const { edit } = this;
      if (saved || this.reviewer) {
        const before = this.revision();
        this.commit();
        if (before === this.revision()) this.owner.schedule(this, before, saved);
      }
      if (edit?.next) this.receipt.saved = { personal: edit.personal, version: edit.next.rev, reason: "Saved this turn" };
      if (proposed) this.receipt.change = edit
        ? (edit.personal ? "Personal" : "Project") + (edit.next ? edit.old ? " updated" : " saved" : " removed")
        : "Skipped · duplicate, protected or insufficient evidence";
    } catch {
      if (proposed) this.receipt.change = "Not saved · memory changed or unavailable";
    }
    return !!this.receipt.change;
  }
}

module.exports = { ProjectMemory, MemoryTurn };
