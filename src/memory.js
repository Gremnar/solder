// @ts-check
"use strict";
// One small compare-and-swap record per scope. Never enumerate personal notes or chats.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { KnowledgeError, digest, validate, freshness, snapshot, problem } = require("./knowledge.js");
const { laneOf } = require("./lanes.js");
const { TEXTS } = require("./prompt.js");

/** @typedef {import("./knowledge.js").Scope} Scope */
/** @typedef {import("./knowledge.js").Source} Source */
/** @typedef {import("./knowledge.js").Entry & {topic:string, updated:number, pinned?:boolean}} Fact */
/** @typedef {{id:string, binding:string, index:number, hash:string, text:string, newer:string[]}} Candidate */
/** @typedef {{rev:string, endpoint:string, grant?:string, reviewModel:string, facts:Fact[], turns:number, reviewed?:string}} State */
const CHANGED = "Automatic memory or its scope changed. Open Project knowledge again.";
const LIMIT = 40;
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
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter(t =>
    !/^(?:and|are|can|could|current|does|for|from|have|how|our|please|project|should|that|the|this|use|using|what|when|where|which|why|will|with|you|file|code|change|update|need|about|would)$/.test(t)));
}

/** @param {Set<string>} words @param {string} text */
function overlap(words, text) {
  return [...terms(text)].filter(t => words.has(t));
}

const UNCERTAIN = /\b(?:maybe|probably|presumably|apparently|today|tomorrow|temporarily|temporary|todo|might|guess|perhaps|experiment|for now|this time)\b/i;

/** Take at most one standalone user sentence, never the composed message.
 * Only the reviewer decides whether this really is a lasting decision.
 * @param {string} question */
function candidate(question) {
  if (typeof question !== "string" || issue(question) ||
      /[{}|]|\x60{3}|(?:do not|don['’]t|never)\s+(?:save|remember|store|share)|\b(?:private|confidential|sensitive|credential|token|pin)\b/i.test(question)) return "";
  const sentence = question.split(/(?<=[.!])\s+/, 1)[0];
  if (sentence.length > 240 || sentence.includes("?") || UNCERTAIN.test(sentence) || terms(sentence).size < 2) return "";
  return /\b(?:uses?|always|never|decided|decision|chose[n]?|standard(?:ize)?|prefer|default|require[sd]?|adopt(?:ed)?|switch(?:ed)?|going forward|from now on|instead of|must)\b/i.test(sentence)
    ? sentence : "";
}

/** @param {Fact} fact */
function describe(fact) {
  return { topic: fact.topic, kind: fact.kind, text: fact.text, ...(fact.pinned ? { userEdited: true } : {}) };
}

class ProjectMemory {
  /** @param {import("./knowledge-ui.js").KnowledgeUI} ui */
  constructor(ui) {
    this.ui = ui;
    this.panel = ui.panel;
    /** @type {AbortController|undefined} */
    this.pending = undefined;
    // Per window, not chat history or SQLite. Forget, corrections and consent
    // changes invalidate prior candidates even if another window made the change.
    /** @type {Map<string,{rev:string, turns:number, entries:Candidate[]}>} */
    this.recent = new Map();
  }

  /** @param {Scope} scope @returns {State} */
  read(scope) {
    return this.ui.store.withDB(db => {
      db.exec("CREATE TABLE IF NOT EXISTS automatic(scope TEXT PRIMARY KEY,rev TEXT,turns INTEGER,data BLOB CHECK(length(data)<=384000)) STRICT");
      const row = db.prepare("SELECT rev,turns,data FROM automatic WHERE scope=?").get(scope.key);
      if (!row) return { rev: "", endpoint: "", reviewModel: "", facts: [], turns: 0 };
      const bytes = Buffer.from(/** @type {Uint8Array} */ (row.data));
      const data = JSON.parse(bytes.toString("utf8"));
      if (typeof row.rev !== "string" || !row.rev.endsWith("-" + digest(bytes)) || typeof row.turns !== "number"
        || !Array.isArray(data.facts) || data.facts.length > LIMIT || !data.facts.every(valid))
        throw new KnowledgeError("Automatic memory is damaged.");
      // An older duplicate-only review grant never authorizes sharing user text.
      return { ...data, reviewModel: data.reviewModel || "", rev: row.rev, turns: row.turns };
    });
  }

  /** A concurrent change (including Forget or Off followed by On) retires outstanding work.
   * @param {Scope} scope @param {State} state */
  write(scope, state, completed = false, review = false) {
    const { endpoint, grant, reviewModel, facts, turns, reviewed } = state;
    if (!facts.every(valid) || facts.length > LIMIT) throw new KnowledgeError("Invalid automatic memory.");
    const bytes = Buffer.from(JSON.stringify({ endpoint, grant, reviewModel, facts, reviewed }));
    const hash = "-" + digest(bytes);
    const rev = completed && state.rev.endsWith(hash) ? state.rev : crypto.randomUUID() + hash;
    this.ui.store.withDB(db => {
      // Counting a turn alone should not invalidate a parallel answer or an open picker.
      if (completed) {
        const row = (rev === state.rev
          ? db.prepare("UPDATE automatic SET turns=turns+1 WHERE scope=? AND rev=? RETURNING turns").get(scope.key, state.rev)
          : db.prepare("UPDATE automatic SET rev=?,turns=turns+1,data=? WHERE scope=? AND rev=? RETURNING turns").get(rev, bytes, scope.key, state.rev));
        if (!row) throw new KnowledgeError(CHANGED);
        state.turns = Number(row.turns);
        return;
      }
      const result = state.rev
        ? db.prepare("UPDATE automatic SET rev=?,turns=?,data=? WHERE scope=? AND rev=? AND (? IS NULL OR turns=?)")
          .run(rev, turns, bytes, scope.key, state.rev, review ? turns : null, turns)
        : db.prepare("INSERT OR IGNORE INTO automatic VALUES (?,?,?,?)").run(scope.key, rev, turns, bytes);
      if (!result.changes) throw new KnowledgeError(CHANGED);
    });
    state.rev = rev;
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
  status(scope) {
    try {
      const state = this.read(scope);
      const mode = !state.endpoint ? "Off" : this.panel.settings().readOnly ? "Paused (read-only)"
        : state.endpoint === this.route(this.panel.chat).endpoint ? "On" : "Paused (gateway changed)";
      return mode + " · " + state.facts.length + " memories · " + scope.root;
    } catch { return "Check availability · " + scope.root; }
  }

  /** @param {Scope} scope */
  async open(scope) {
    const win = this.ui.api.window, p = this.panel;
    const current = () => {
      if (p.syncChat() === "gone" || !this.ui.choices(p.chat, true).some(s => s.binding === scope.binding))
        throw new KnowledgeError(CHANGED);
    };
    current();
    const state = this.read(scope);
    const on = !!state.endpoint;
    const canSetup = () => {
      try { return on && !p.settings().readOnly && this.route(p.chat).endpoint === state.endpoint; }
      catch { return false; } // Keep Off, inspect and Forget available.
    };
    const row = await win.showQuickPick([
      { label: on ? "Turn off automatic memory" : "Turn on automatic memory…", action: "toggle",
        detail: on ? "Keep saved memories. Stop learning, recall and review." : "Share relevant memories with this folder's coding model." },
      ...(state.reviewModel || canSetup() ? [{ label: state.reviewModel ? "Turn off Assist review" : "Set up unbilled Assist review…", action: "review",
        detail: state.reviewModel ? "Confirmed model · " + state.reviewModel : "Optional review of recent user decisions and memories every five turns" }] : []),
      { label: "How automatic memory works", action: "help" },
      ...state.facts.map(fact => ({ label: fact.topic + " · " + fact.text, action: fact.topic, fact,
        detail: fact.kind + (fact.pinned ? " · edited by you" : "") + (fact.source ? " · " + fact.source.file : "") })),
    ], { title: "Automatic memory · " + scope.root, placeHolder: "Search memories to inspect, correct or forget (" + state.facts.length + "/" + LIMIT + ")", matchOnDetail: true });
    if (!row) return;
    current();
    if ("fact" in row) {
      const fact = row.fact;
      const details = [fact.text, new Date(fact.updated).toLocaleString()];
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
          prompt: "Shared on relevant questions and protected from automatic changes.", validateInput: value => issue(value) || null });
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
        Object.assign(fact, { text: text.trim(), pinned: true, updated: Date.now() });
      } else if (action === "Forget") state.facts = state.facts.filter(f => f !== fact);
      else return;
    } else if (row.action === "help") {
      return void await win.showInformationMessage("Automatic memory", { modal: true, detail:
        "One trusted project or working folder. On ordinary writable questions, the model can remember a decision or a finding from a saved file. Up to three matching observations go to the configured gateway. Changed or unsaved sources are skipped. Personal notes stay separate. Optional Assist review can send up to five short user sentences and six memories every five completed turns to recover missed decisions, correct or consolidate.\n\nForget removes the local memory. It cannot retract earlier requests, quoted replies or history. A future turn can learn the fact again. See Guide for limits." });
    } else if (row.action === "toggle" && on) {
      state.endpoint = state.reviewModel = "";
    } else if (row.action === "review" && state.reviewModel) {
      state.reviewModel = "";
    } else {
      const { endpoint, origin } = this.route(p.chat);
      if (!on) {
        const answer = await win.showWarningMessage("Enable automatic memory for this folder?", { modal: true,
          detail: scope.root + "\n\nThe coding model can save and correct facts locally in plain text. Relevant memories (including existing ones) go automatically to chat models at " + origin +
            ". Responses can quote them in chat history. Keep sensitive information out. Personal notes remain separate. Read-only mode pauses memory. Assist review is off." }, "Enable");
        if (answer !== "Enable") return;
        state.endpoint = endpoint;
      } else {
        if (!canSetup()) throw new KnowledgeError("Review needs writable memory on the enabled gateway.");
        const ids = this.candidates();
        if (!ids.length) throw new KnowledgeError("No listed Assist model available. Check Settings and refresh the model list.");
        const id = await win.showQuickPick(ids, { title: "Choose an unbilled Assist model at " + origin });
        if (!id || await win.showWarningMessage("Confirm this model is unbilled", { modal: true,
          detail: scope.root + "\n\nEvery five eligible turns, " + id + " at " + origin +
            " can receive up to five short sentences from your new messages in this scope (up to 240 characters each) and six automatic memories. It can save a sentence verbatim as a decision, correct one or remove a duplicate. No attachments, personal notes or tool output. Keep sensitive details out. Solder cannot verify pricing. No fallback." }, "Confirm unbilled") !== "Confirm unbilled") return;
        if (!this.candidates().includes(id)) throw new KnowledgeError(CHANGED);
        state.reviewModel = id;
      }
      if (state.endpoint !== this.route(p.chat).endpoint) throw new KnowledgeError(CHANGED);
      state.grant = crypto.randomUUID(); // Re-enabling the same settings is a new consent.
    }
    current();
    this.cancel();
    this.recent.delete(scope.key);
    state.turns = 0;
    delete state.reviewed;
    this.write(scope, state);
  }

  /** @param {any} run @param {string} question */
  start(run, question) {
    try {
      if (!fs.existsSync(this.ui.store.file) || run.readOnly || this.panel.settings().readOnly ||
          run.chat.messages.some((/** @type {any} */ m) => m.meta?.personalNote)) return;
      const scopes = this.ui.choices(run.chat, true);
      if (scopes.length !== 1) return;
      const scope = scopes[0], state = this.read(scope);
      if (!state.endpoint) return;
      const route = this.route(run.chat);
      if (route.endpoint !== state.endpoint) return;
      return new MemoryTurn(this, run, scope, state, route.recipient, question);
    } catch { return; } // Optional, including on hosts without SQLite.
  }

  cancel() {
    this.pending?.abort();
    this.pending = undefined;
  }

  /** One idle attempt per five successful turns. The fifth checkpoint claims
   * the work across windows. No transcript, tools, session, retry or fallback.
   * @param {MemoryTurn} turn @param {string} before */
  schedule(turn, before) {
    const { state, scope, run } = turn;
    if (!state.reviewModel) return;
    const prior = this.recent.get(scope.key);
    this.recent.delete(scope.key);
    let entries = prior?.rev === before && prior.turns + 1 === state.turns ? prior.entries : [];
    if (before !== state.rev) {
      const { text, topic } = state.facts[0];
      entries = entries.filter(e => e.text.toLowerCase() !== text.toLowerCase());
      for (const entry of entries) entry.newer.push(topic);
    } else if (turn.evidence) entries.unshift(turn.evidence);
    if (state.turns % 5) {
      if (this.recent.size >= 8) this.recent.delete(this.recent.keys().next().value ?? "");
      if (entries.length) this.recent.set(scope.key, { rev: state.rev, turns: state.turns, entries });
      return;
    }
    if ((!entries.length && state.facts.length < 2) || this.pending || this.panel.chat !== run.chat) return;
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
    const { state, scope, run } = turn, p = this.panel;
    const model = state.reviewModel;
    const usable = entries.filter(e => this.eligible(e));
    const decisions = usable.map(e => e.text);
    const others = [...new Set(usable.map(e => e.id))].filter(id => id !== run.id);
    const words = terms(decisions.join(" "));
    const ranked = state.facts.filter(f => !f.pinned)
      .map(f => ({ f, hits: overlap(words, f.text).length })).sort((a, b) => b.hits - a.hits);
    const facts = [];
    for (const { f } of ranked) {
      if (turn.fresh(f)) facts.push(f);
      if (facts.length === 6) break;
    }
    facts.sort((a, b) => state.facts.indexOf(a) - state.facts.indexOf(b));
    if (!decisions.length && facts.length < 2) return;
    const guard = () => {
      if (signal.aborted || p.runs.size || p.chat !== run.chat || !turn.current(true) || !this.candidates().includes(model)
          || usable.some(e => !this.eligible(e)) || others.some(id => !p.store.currentOnDisk(id)) || facts.some(f => !turn.fresh(f))) throw new KnowledgeError(CHANGED);
    };
    guard();
    const fingerprint = digest(JSON.stringify([facts, decisions]));
    if (state.reviewed === fingerprint) return;
    const content = TEXTS.reviewMemory + "\n" + JSON.stringify({
      candidates: decisions.map((text, i) => ({ number: i + 1, text })),
      memories: facts.map((fact, i) => ({ number: i + 1, ...describe(fact) })),
    });
    const reply = await p.replyFor(null, { model, assist: true, stream: false, background: true, signal,
      messages: [{ role: "user", content }], beforeSend: guard });
    guard();
    if (reply.calls?.length || !/^(?:stop|end_turn|completed)$/.test(reply.finishReason)) return;
    if (reply.content.trim() === "NONE") {
      state.reviewed = fingerprint;
      this.write(scope, state, false, true);
      return;
    }
    const save = /^SAVE ([1-5]) ([a-z][a-z0-9-]{2,47})$/.exec(reply.content.trim());
    if (save) {
      const index = Number(save[1]) - 1, text = decisions[index], topic = save[2];
      if (!text) return;
      const fact = { topic, kind: "Decision", text, source: null, updated: Date.now() };
      const previous = state.facts.find(f => f.topic === topic);
      const tokens = terms(text);
      const related = (/** @type {string} */ other) => overlap(tokens, other).length >= 2;
      if (!valid(fact)) return;
      // Shared vocabulary alone cannot identify a decision. Only the matching
      // topic can be replaced, and a newer foreground correction wins.
      if (previous && (previous.kind !== "Decision" || !facts.includes(previous) ||
          usable[index].newer.includes(topic) || !related(previous.text))) return;
      if (!previous && state.facts.length >= LIMIT) return;
      if (state.facts.some(f => f.text.toLowerCase() === text.toLowerCase() ||
          (f.pinned && f.kind === "Decision" && related(f.text)))) return;
      state.facts = [fact, ...state.facts.filter(f => f !== previous)];
      this.write(scope, state, false, true);
      return;
    }
    const match = /^DROP ([1-6]) KEEP ([1-6])$/.exec(reply.content.trim());
    if (!match || match[1] <= match[2]) return;
    const older = facts[Number(match[1]) - 1], newer = facts[Number(match[2]) - 1];
    if (!older || !newer || older.kind !== newer.kind || older.source?.file !== newer.source?.file ||
        overlap(terms(older.text), newer.text).length < 2) return;
    state.facts = state.facts.filter(f => f !== older);
    this.write(scope, state, false, true);
  }
}

class MemoryTurn {
  /** @param {ProjectMemory} owner @param {any} run @param {Scope} scope @param {State} state @param {string} recipient @param {string} question */
  constructor(owner, run, scope, state, recipient, question) {
    this.owner = owner;
    this.run = run;
    this.scope = scope;
    this.state = state;
    this.recipient = recipient;
    this.client = owner.panel.client();
    this.words = terms(question.slice(0, 4000));
    const text = state.reviewModel && candidate(question);
    /** @type {Candidate|null} */
    this.evidence = text ? { id: run.id, binding: scope.binding, index: run.chat.messages.length, hash: digest(question), text, newer: [] } : null;
    /** @type {Map<string,Source>} */
    this.sources = new Map();
    this.proposal = "";
    this.done = false;
    this.continued = false;
    // Avoid repeating verbatim context from recent answers in this chat.
    const recent = run.chat.messages.slice(-6).filter((/** @type {any} */ m) => m.role === "assistant")
      .map((/** @type {any} */ m) => m.content.slice(-4000)).join("\n");
    this.relevant = state.facts.map(fact => {
      const hits = overlap(this.words, fact.topic + " " + fact.text);
      const score = hits.length >= 2 || hits.some(t => t.length >= 5 && fact.topic.split("-").includes(t)) ? hits.length : 0;
      return { fact, score };
    }).filter(m => m.score).sort((a, b) => b.score - a.score).slice(0, 5).map(m => m.fact);
    this.matches = this.relevant.filter(f => !question.includes(f.text) && !recent.includes(f.text) && this.fresh(f)).slice(0, 3);
    // Link only what the parent actually read, including a check against a
    // stale editor buffer. Never fingerprint a later version at answer time.
    run.tools.observeRead = (/** @type {string} */ full, /** @type {string} */ shown, /** @type {number} */ start, /** @type {string} */ text) => {
      this.sources.delete(shown);
      try {
        if (this.sources.size >= 12 || text.length > 2 * 1024 * 1024) return;
        this.sources.set(shown, snapshot(scope, full, start, owner.ui.dirty(), text));
      } catch { /* unavailable evidence */ }
    };
  }

  /** @param {Fact} fact */
  fresh(fact) {
    return !fact.source || freshness(this.scope, fact.source, this.owner.ui.dirty()) === "Unchanged";
  }

  current(latestTurn = false, learningOnly = false) {
    try {
      const p = this.owner.panel, chat = this.run.chat;
      if (p.settings().readOnly || this.client !== p.client() || this.owner.route(chat).recipient !== this.recipient ||
          p.store.removed.has(chat.id) || p.store.changedElsewhere(chat.id) || (latestTurn && !p.store.currentOnDisk(chat.id)) ||
          !this.owner.ui.choices(chat, true).some(s => s.binding === this.scope.binding)) return false;
      const now = this.owner.read(this.scope);
      // No facts in this request. Sibling learning may advance the revision
      // during cooldown. The final save still requires the original revision.
      if (learningOnly) return now.endpoint === this.state.endpoint && now.grant === this.state.grant &&
        now.reviewModel === this.state.reviewModel;
      return now.rev === this.state.rev && (!latestTurn || now.turns === this.state.turns);
    } catch { return false; }
  }

  /** @param {string} context */
  key(context) { return digest(this.scope.binding + this.recipient + context); }

  // Never carry an Assist session holding retired evidence into a new request.
  context() {
    if (!this.current()) return "";
    this.matches = this.matches.filter(f => this.fresh(f));
    return (this.matches.length ? TEXTS.memory + "\n" + JSON.stringify(this.matches.map(describe)) + "\n" : "") + TEXTS.learn;
  }

  /** A wire-only suffix on the latest user message. No mutation of stored
   * history, Assist's sent copy, prefix, summaries or worker requests.
   * @param {any} request @param {string} context */
  prepare(request, context) {
    this.proposal = "";
    if (!context) return request;
    const messages = request.messages.slice();
    const i = messages.findLastIndex((/** @type {any} */ m) => m.role === "user");
    const m = messages[i];
    const suffix = request.session ? (this.continued ? "" : TEXTS.learn) : context;
    if (suffix) {
      const extra = "\n\n" + suffix;
      messages[i] = { ...m, content: Array.isArray(m.content) ? [...m.content, { type: "text", text: extra }] : m.content + extra };
    }
    return { ...request, messages, beforeSend: () => {
      if (context === TEXTS.learn ? !this.current(false, true)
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

  learn() {
    const fields = this.proposal.split("|");
    const [, kind, topic, text, file] = fields;
    const source = file ? this.sources.get(file) : null;
    if (fields.length !== (kind === "Finding" ? 5 : 4) || (file && !source) || !text?.trim()) return;
    const fact = { topic, kind, text: text.trim(), source: source || null, updated: Date.now() };
    if (!valid(fact) || !this.fresh(fact) || (kind === "Decision" && !overlap(this.words, text).length)
        || UNCERTAIN.test(text)) return;
    const { facts } = this.state;
    const previous = facts.find(f => f.topic === topic);
    if (previous && (previous.pinned || previous.kind !== kind || (previous.text === fact.text && previous.source?.hash === source?.hash) ||
        (source ? previous.source?.file !== source.file : !this.relevant.includes(previous)))) return;
    if (!previous && facts.length >= LIMIT) return;
    if (facts.some(f => f !== previous && f.text.toLowerCase() === fact.text.toLowerCase())) return;
    this.state.facts = [fact, ...facts.filter(f => f !== previous)];
  }

  finish() {
    try {
      if (!this.done || !this.current() || !this.owner.panel.store.currentOnDisk(this.run.id)) return;
      if (this.proposal) {
        try { this.learn(); } catch { /* discard malformed suggestions */ }
      }
      if (!this.proposal && !this.state.reviewModel) return;
      const before = this.state.rev;
      this.owner.write(this.scope, this.state, true);
      this.owner.schedule(this, before);
    } catch { /* Memory never changes a successful chat into a failure. */ }
  }
}

module.exports = { ProjectMemory, MemoryTurn };
