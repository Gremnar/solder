// @ts-check
"use strict";
// Automatic memory only. Never enumerate personal notes or chats.
const path = require("node:path");
const crypto = require("node:crypto");
const { KnowledgeError, digest, validate, freshness, snapshot, problem } = require("./knowledge.js");
const rows = require("./memory-store.js");
const { CHANGED } = rows;
const { MemoryPage } = require("./memory-page.js");
const { MemorySearch } = require("./memory-search.js");
const { laneOf } = require("./lanes.js");
const { TEXTS, MEMORY, MEMORY_TOOLS } = require("./prompt.js");
const protocol = require("./memory-protocol.js");

/** @typedef {import("./knowledge.js").Scope} Scope */
/** @typedef {import("./knowledge.js").Source} Source */
/** @typedef {import("./memory-store.js").Fact} Fact */
/** @typedef {{id:string, binding:string, index:number, hash:string, text:string, personal:boolean, started:number, newer:string[]}} Candidate */
/** @typedef {import("./memory-store.js").State} State */
// Folder keys are SHA-256 digests. This row is local to the VS Code profile.
const PROFILE = { key: "personal" };
const TOPIC = /^[a-z][a-z0-9-]{2,47}$/;
const PRIVATE = /(?:https?:\/\/|[a-z]:[\\/]|\\\\|\S+@\S+|\b(?:password|passwd|bearer|secret|api[_ -]?key|access[_ -]?token)\b)/i;
const MEMORY_REJECT_LIMIT = 3;
const MEMORY_STEP_LIMIT = 8;
const MEMORY_DISTINCT_MISSES = 2;

/** Canonical lookup key for relative paths within one verified scope. Rejects absolute, UNC, and traversal paths.
 * @param {string} p */
function sourcePathKey(p) {
  if (typeof p !== "string") return "";
  let s = p.trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  if (!s || s.startsWith("/") || /^[a-z]:/i.test(s)) return "";
  const parts = s.split("/");
  if (parts.some(seg => !seg || seg === "." || seg === "..")) return "";
  return process.platform === "win32" ? s.toLowerCase() : s;
}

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

const NO_RECALL = /\b(?:do not|don['’]t|never)\s+(?:use|recall|access|consult|search)\s+(?:(?:any|my|your|the|saved|automatic)\s+)*memor(?:y|ies)\b/i;
const NO_SAVE = /(?:do not|don['’]t|never)\s+(?:save|remember|store|share|learn)|\b(?:keep (?:it|this) private|off the record)\b/i;
const UNCERTAIN = /\b(?:maybe|probably|presumably|apparently|today|tomorrow|temporarily|temporary|todo|might|guess|perhaps|experiment|for now|this time)\b/i;

/** Take at most one standalone user decision, never the composed message.
 * Only the reviewer decides whether this really is a lasting decision.
 * @param {string} question */
function candidate(question) {
  if (typeof question !== "string" || issue(question.replace(/[\r\n]/g, " ")) || NO_SAVE.test(question) ||
      /[{}|]|\x60{3}|\b(?:private|confidential|sensitive|credential|token|pin)\b/i.test(question)) return "";
  const sentence = question.split(/(?<=[.!])\s+/, 1)[0];
  if (preference(sentence)) {
    if (sentence.length > 240 || !assertion(sentence) || WITHDRAW.test(sentence) ||
        /[\r\n]/.test(question) || RESTRICTED.test(question.slice(sentence.length))) return "";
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
  // Review saves a single verbatim statement. Leave withdrawals and
  // changes that need a separate subject or qualifier to the live turn.
  return statements(question).find(s => s.length <= 240 && !WITHDRAW.test(s) && !preference(s) && subjects(s).size >= 2 &&
    !RESTRICTED.test(question.replace(s, "")) &&
    /\b(?:uses?|always|never|decided|decision|chose[n]?|standard(?:ize)?|prefers?|default|require[sd]?|adopt(?:ed)?|switch(?:ed)?|going forward|from now on|instead of|must|should)\b/i.test(s)) || "";
}

// Personal memory is extractive. A model can select a screened statement,
// never send its own prose, file evidence or a project-specific slug elsewhere.
const LOCAL = /[\\/:;]|[a-z0-9_]\.[a-z_]|(?:^|\s)[.~]\w|\b(?:here|this|these|that|those|our|we|local|locally|except|unless|when|because|but|while|if|repo(?:sitory)?|workspace|folder|utility|module|package|service|server|client|app|application|architecture|schema|database|path|bug|issue|error|fix|troubleshoot|file|script|project)\b/i;

const RESTRICTED = /\b(?:only|solely|just|exclusively|alone)\b/i;

// "Across my workspace" stays local. "Across my workspaces" and "in every workspace" can travel.
const GENERAL = /\b(?:(?:across (?:all (?:of )?)?|(?:in|for|on) all (?:of )?)(?:my )?(?:work|projects|repos|workspaces)|(?:in|for|on) every (?:project|repo|workspace))\b/i;

/** @param {string} text Screened first sentence of the current typed message. */
function preference(text) {
  const body = text.replace(GENERAL, "").replace(/^[ ,]+|[ ,.!\s]+$/g, "");
  const rest = body.replace(/^i(?: (?:work in|develop in|am on|am limited to)|['’]m (?:on|limited to))\s+/i, "I use ");
  const environment = /^i (?:now )?(?:only )?(?:use|have|need|run) (?:only )?(?:windows|powershell|linux|macos)\b/i;
  if (!rest || LOCAL.test(rest) || RESTRICTED.test(rest.replace(environment, ""))) return false;
  if (GENERAL.test(text)) return /^(?:i |my |always |never |use |prefer )/i.test(rest);
  // Without explicit general scope, a preposition may introduce a local name.
  const style = rest.replace(/\s+with (?:short|brief|concise|detailed|inline) (?:comments?|examples?|explanations?)$/i, "");
  if (/\b(?:in|on|for|at|with|under|using|from)\s+/i.test(style)) return false;
  return environment.test(rest) || /^(?:i (?:now )?(?:always|never|prefer|like)|my (?:default|preference))\b/i.test(body)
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

// Model selects the exact version and interprets the subject. Validate
// current evidence independently of the words used to rank the old row.
const WITHDRAW = /\b(?:no longer|withdraw(?:n)?|discontinue|cancel(?:led)?|drop|dropped|retire[ds]?|retiring|stop(?:ped)? (?:using|requiring|enforcing)|obsolete|discontinued|remove[ds]?|abandon(?:ed)?|forget|revoke[ds]?|revert(?:ed)?|doesn['’]t apply|isn['’]t required|lift(?:ed)?|scrap(?:ped)?|end(?:ed)? the requirement)\b/i;
const TENTATIVE = /\b(?:propos(?:e[ds]?|al|ing)|suggest(?:s|ed|ing|ion)?|consider(?:ing)?|pretend|just once|thinks?|believes?|wants|wrote|writes|told|asked|requested|recommends?|according to)\b/i;
const CHOICE = /\b(?:use[sd]?|always|never|decide[ds]?|chose[n]?|standard(?:ize)?|prefer[s]?|default|require[sd]?|adopt(?:ed)?|switch(?:ed)?|going forward|from now on|instead|must|keep|make|change[ds]?|replace[ds]?|want|move[ds]? to|now|should|go with|going with|set|pick|choose|stick with)\b/i;

// Check the original block before a line break or sentence split can
// detach a quote, indented code or a paste from its heading.
const BLOCK = /^(?:[ \t]*(?:>|[\p{L}\p{N}_.-]+:[ \t])| {4}|\t)|:[ \t]*\r?\n|\x60{3}|~{3}/mu;
const ANALYSIS = /(?:^|[.!?][ \t]+)(?:(?:can|could|would) you )?(?:please )?(?:check|explain|read|review|show|list|describe|verify|investigate|summari[sz]e|translate)\b/i;

/** @param {string} text @param {boolean} [project] */
function assertion(text, project = false) {
  // Subject-first "should" can specify a project rule. Keep the stricter
  // test for withdrawals and personal preferences.
  if (/\bshould\b/i.test(text) && (!project || /^\s*should\b|\b(?:i|we|you|they)\s+should\b/i.test(text))) return false;
  // Reject fenced blocks, quotes, speaker labels, indented code and standalone backticked lines before stripping inline code.
  if (BLOCK.test(text) || /^\s*\x60[^\x60]+\x60[.!]?\s*$/.test(text)) return false;
  // Inline identifiers and short single-line commands (including relative Windows paths like .\build.ps1)
  // are ordinary developer prose. Quoted statements, traversal/UNC/drive paths, shell syntax and code blocks still fail.
  text = text.replace(/(?<!\x60)\x60([\w./-](?:[\w.:/-]|\\(?=[\w.-])| (?=[\w./-])){0,60})\x60(?!\x60)/g, (match, inner) =>
    /(?:^|[\\/])\.\.(?:[\\/]|$)|(?:^| )[a-z]:/i.test(inner) ? match : inner);
  return !issue(text) && !UNCERTAIN.test(text) && !NO_SAVE.test(text) &&
    !BLOCK.test(text) && !TENTATIVE.test(text) &&
    !/[?"“”‘\x60{}|]|(?:^|\s)'|\b(?:if|unless|suppose|example|hypothetical|imagine|quote[ds]?|says?|said|asks?|could|would|might|whether|reportedly|private|confidential|sensitive|credential|token|pin)\b/i.test(text);
}

// Screen before splitting a clause. A condition, quotation or attribution
// must not turn into an instruction when its introductory words are removed.
/** @param {string} question */
function statements(question) {
  // Strip only an affirmative inline label. A heading before a list, a
  // speaker label or a quote still has to pass the original block checks.
  question = question.replace(/(^|[.!?][ \t]+)(?:(?:my|our) )?(?:decision|rule|convention|correction|remember):[ \t]+(?=\p{L})/gimu, "$1");
  // A following line may be the text to analyze. Never give the reviewer
  // that line without its introduction as a decision in the user's voice.
  if (question.split(/\r?\n/).slice(0, -1).some(line => ANALYSIS.test(line.trim()))) return [];
  if (BLOCK.test(question) || /["“”]|\b(?:example|suppose|hypothetical|suggestion|quote|said|says?|wrote|asked|thinks?|propose|suggest|consider|pretend)\s*[:.]\s/i.test(question)) return [];
  return question.split(/(?<=[.!?])\s+/).filter(s => assertion(s.replace(/[\r\n]/g, " "), true))
    .flatMap(s => s.split(/\r?\n+/)).map(s => s.trim()).filter(Boolean).flatMap(s => {
      const parts = s.split(/[,;:]\s+(?=(?:then |please )?(?:(?:we|i) (?:now )?)?(?:use|switch|change|replace|drop|retire|stop|no longer|adopt|require|prefer|make|keep)\b)/i);
      // Keep the scope and polarity with the instruction.
      if (/^(?:for|in|on|at|within)\b/i.test(s) || /\b(?:not|never|don['’]t|only|except)\b/i.test(parts[0])) return [s];
      return parts;
    }).filter(s => assertion(s, true));
}

/** Prefer a more specific named sibling, e.g. imports vs exports.
 * @param {Fact} old @param {Fact[]} facts @param {string} text */
function sibling(old, facts, text) {
  const words = terms(text);
  const score = (/** @type {Fact} */ f) => overlap(words, f.topic).length;
  const target = score(old);
  return facts.some(f => f !== old && f.kind === old.kind && score(f) > target &&
    (score(f) > 1 || overlap(terms(f.topic), old.topic).length > 0));
}

/** @param {string} text */
function withdrawal(text) {
  return assertion(text) && WITHDRAW.test(text) &&
    !/\b(?:not|never|still|don['’]t|didn['’]t|hasn['’]t|haven['’]t|wasn['’]t|won['’]t|shouldn['’]t)\b/i.test(text);
}

/** A withdrawal must name what is going away. A ref alone, "that
 * rule" or a shared generic noun cannot establish this.
 * @param {string} input @param {Fact} old @param {Fact[]} [project] */
function withdraws(input, old, project) {
  if (!withdrawal(input)) return false;
  const words = (/** @type {string} */ s) => subjects(s.replace(/\blayouts?\b/gi, "interface")
    .replace(/\b(import|export)s\b/gi, "$1"));
  const direct = /\b(?:drop(?:ped)?|remove[ds]?)\b/i.test(input);
  const rule = /\b(?:rule|requirement|preference|decision|memory|convention)\b/i;
  const namedRule = project && rule.test(input);
  // Dropping a project object is not a request to erase a memory.
  if (project && direct && !namedRule) return false;
  // Validate the whole withdrawal above. Only a trailing explanation of
  // obsolescence can be left out of the exact subject match.
  const subject = namedRule ? input.replace(/,\s+it(?:['’]s| is) (?:outdated|out of date|obsolete)[.!]?$/i, "") : input;
  const named = words(subject.replace(GENERAL, "").replace(WITHDRAW, ""));
  if (namedRule) named.delete("old");
  for (const word of named) if (rule.test(word) || /^(?:local|please|anymore|using)$/.test(word)) named.delete(word);
  if (!named.size) return false;
  const matches = (/** @type {Fact} */ fact) => {
    const target = words(fact.topic + " " + fact.text);
    const hits = [...named].filter(t => target.has(t)).length;
    return hits === named.size || (!direct && !namedRule && hits >= 2);
  };
  return matches(old) && !(namedRule && project.some(f => f !== old && matches(f)));
}

// Recognize just a named restriction. Short follow-ups may narrow an
// existing choice, never introduce a different value or change polarity.
const LIMIT = /\bonly (?:for|in|on) (?:the )?([\w-]+)|\b([\w-]+)(?:-only\b| only(?=[.!?,]|$))/i;
/** @param {string} s */
function restriction(s) {
  const match = LIMIT.exec(s);
  return (match?.[1] || match?.[2] || "").toLowerCase();
}

/** Require the new value itself, not just a repeated subject from history.
 * @param {string} input @param {string} text @param {Fact|undefined} old */
function grounded(input, text, old) {
  const limit = restriction(input);
  const negative = /\b(?:not|never|don['’]t)\b/i;
  if (limit) {
    if (restriction(text) !== limit) return false;
    if (/^only (?:for|in|on) (?:the )?[\w-]+[.!]?$/i.test(input)) {
      if (!old || /^(?:it|this|that|them|those|these|us|me|one|here|there)$/.test(limit)) return false;
      const subject = (/** @type {string} */ s) => (s.toLowerCase().replace(/\b(?:uis?|interfaces?)\b/g, "interface")
        .match(/[\p{L}\p{N}_]+/gu) || []).filter(w => !/^(?:a|the|use|uses|is|are|i|prefer|we|for|this|project)$/.test(w)).join(" ");
      return !!subject(old.text) && subject(old.text) === subject(text.replace(LIMIT, ""));
    }
  }
  // A contrast names the rejected value too. It cannot support choosing it.
  const contrast = /,\s+not\s+|\s+instead of\s+/i;
  const [positive, excluded] = input.split(contrast);
  if (excluded) {
    text = text.split(contrast)[0];
    const chosen = terms(positive);
    if (overlap(terms(excluded.split(/\s+for\s+/i)[0]), text).some(w => !chosen.has(w))) return false;
    input = positive;
  }
  // Sharing a value alone cannot move a choice between named subjects.
  const purpose = /\bfor (?:the )?([^,;.!?]+)/i;
  const subject = purpose.exec(input)?.[1], proposed = purpose.exec(text)?.[1];
  if (subject && proposed && terms(subject).size && !overlap(terms(subject), proposed).length) return false;
  const scope = /^(?:for|in|on|at|within) (?:the )?([^,;:]+)[,;:]/i.exec(input)?.[1];
  if (scope && terms(scope).size && !overlap(terms(scope), text).length) return false;
  const declaration = /\b(?:is|are|will be|shall be|has to be|going with)\b/i.test(input);
  const replacement = old && /\b(?:instead|switch(?:ed)? to|replace[ds]? .+ with|moved? to)\b/i.test(input);
  if (!(CHOICE.test(input) || declaration || replacement) || (WITHDRAW.test(input) && !replacement) ||
      /\b(?:as (?:before|usual)|previous(?:ly)?|what we discussed|old (?:choice|way|format)|remembered|from (?:our|the) (?:chat|history))\b/i.test(input) ||
      negative.test(input) !== negative.test(text) || ANALYSIS.test(input)) return false;
  const values = (/** @type {string} */ s) => new Set(s.toLowerCase().match(/[\p{L}\p{N}_]+(?:[.][\p{L}\p{N}_]+)*|[,;|]/gu) || []);
  const before = values(old ? old.text + " " + old.topic.replaceAll("-", " ") : ""), after = values(text);
  const value = input.replace(LIMIT, "").replace(/^.*?\bshould\b/i, "");
  const words = [...values(value)].filter(w => !CHOICE.test(w) &&
    !/^(?:a|an|i|we|it|our|my|the|this|that|to|of|for|here|in|is|are|on|please|from|with|and|as|rather|than|was|be)$/.test(w));
  const newWords = words.filter(w => !before.has(w));
  return (newWords.length ? newWords : words).some(w => after.has(w));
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
    this.page = new MemoryPage(this, valid);
    this.control = new AbortController();
    /** @type {AbortController|undefined} */
    this.pending = undefined;
    // Per window, not chat history or SQLite. Forget, corrections and consent
    // changes invalidate prior candidates even if another window made the change.
    /** @type {Map<string,{rev:string, turns:number, entries:Candidate[]}>} */
    this.recent = new Map();
    /** A new connection cannot vouch for an old held session. @type {WeakMap<object,string>} */
    this.connections = new WeakMap();
  }

  get enabled() { return this.panel.settings?.().automaticMemory === true; }

  // A fresh activation cannot resume earlier work, even with the same
  // user grants, client, model, chat, rows and Assist session.
  reset() {
    this.cancel();
    this.recent.clear();
    this.connections = new WeakMap();
    this.control.abort();
    this.control = new AbortController();
  }

  /** @param {{key:string}} scope @param {import("node:sqlite").DatabaseSync} [db] @param {string} [endpoint] @returns {State} */
  read(scope, db, endpoint) {
    if (!db) return this.ui.store.withDB(client => this.read(scope, client, endpoint));
    return rows.read(db, scope.key, valid, endpoint);
  }

  /** Picker actions check the grant and, when editing, just the selected row.
   * @param {{key:string}} scope @param {State} state @param {import("./memory-store.js").Change} [edit] */
  write(scope, state, edit, check = (/** @type {import("node:sqlite").DatabaseSync} */ _db) => {}) {
    const key = scope.key;
    this.ui.store.withDB(db => {
      db.exec("BEGIN IMMEDIATE");
      check(db);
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
    if (!this.enabled) return "Automatic memory is off · Settings → Memory. Open to inspect or forget saved entries.";
    try {
      const state = this.read(personal ? PROFILE : scope);
      const mode = !state.endpoint ? "Off" : personal && this.read(scope).exclude ? "Paused here" : this.panel.settings().readOnly ? "Paused (read-only)"
        : state.endpoint === this.route(this.panel.chat).endpoint ? "On" : "Paused (gateway changed)";
      return mode + " · " + state.facts.length + " memories" + (state.damaged.length ? " · " + state.damaged.length + " unreadable" : "") + " · " + (personal ? "Across trusted projects in this profile" : scope.root);
    } catch { return "Check availability"; }
  }

  /** The tab supplies a checked action from one page. The native picker can
   * still select any entry. Both go through the same prompts and writer.
   * @param {Scope} scope @param {boolean} personal
   * @param {{action:string,ref?:import("./memory-store.js").Ref,check:()=>void}} [selection] */
  async open(scope, personal = false, selection) {
    const target = personal ? PROFILE : scope;
    const title = personal ? "Personal memory · This VS Code profile" : "Project memory · " + scope.root;
    const win = this.ui.api.window, p = this.panel;
    const { enabled, control } = this;
    const current = () => {
      const synced = p.syncChat();
      if (selection && synced !== "same") { this.page.invalidate(); p.post(); throw new KnowledgeError(CHANGED); }
      if (control.signal.aborted || enabled !== this.enabled || synced === "gone" || !this.ui.choices(p.chat, true).some(s => s.binding === scope.binding))
        throw new KnowledgeError(CHANGED);
      selection?.check();
    };
    // The page just synced the chat and checked this binding. Keep its grant
    // and row checks, without walking the share twice more before any await.
    if (selection) selection.check();
    else current();
    const state = !selection ? this.read(target) : this.ui.store.withDB(db => selection.ref
      ? rows.read(db, target.key, valid, undefined, selection.ref) : rows.settings(db, target.key, valid));
    const local = personal ? this.ui.store.withDB(db => rows.settings(db, scope.key, valid)) : state;
    const on = !!state.endpoint;
    const canSetup = () => {
      try { return enabled && on && !p.settings().readOnly && this.route(p.chat).endpoint === state.endpoint; }
      catch { return false; } // Keep Off, inspect and Forget available.
    };
    const pausedByProject = personal && !local.exclude && local.reviewModel && local.reviewModel !== state.reviewModel &&
      local.endpoint === state.endpoint && canSetup();
    const setup = canSetup() && !(personal && local.exclude);
    let embedding;
    try { if (setup) embedding = this.search.config(state.endpoint); } catch { /* keyword only */ }
    const approved = !!state.meaning && embedding?.grant === state.meaning;
    let probes = 32;
    const options = [
      ...(!enabled ? [{ label: "Automatic memory is off · Open Settings → Memory…", action: "settings",
        detail: "Saved entries and approvals are kept. You can still inspect, forget or revoke approvals here." }] : []),
      ...(enabled || on ? [{ label: (on ? "Turn off " : "Turn on ") + (personal ? "personal memory" : "project memory") + (on ? "" : "…"), action: "toggle",
        detail: on ? "Keep entries. Stop learning, recall and review at this level." :
          personal ? "Use preferences across trusted projects and folders in this profile." : "Share relevant memories with this folder's coding model." }] : []),
      ...(state.reviewModel || canSetup() ? [{ label: state.reviewModel ? "Turn off Assist review" : "Set up unbilled Assist review…", action: "review",
        detail: state.reviewModel ? "Confirmed model · " + state.reviewModel +
          (pausedByProject ? " · Paused here because project review uses " + local.reviewModel : "") :
          "Optional review of recent user decisions and memories every five turns" }] : []),
      { label: "How automatic memory works", action: "help" },
      ...(personal && on && (enabled || !local.exclude) ? [{ label: local.exclude ? "Allow personal memory here" : "Pause personal memory here",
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
    ];
    const row = selection ? options.find(option => selection.ref
      ? "fact" in option || "ref" in option
      : option.action === selection.action && !("fact" in option || "ref" in option))
      : await win.showQuickPick(options, { title, placeHolder: "Search memories to inspect, " + (enabled ? "correct " : "") + "or forget (" + state.facts.length + ")", matchOnDetail: true });
    if (!row && selection) throw new KnowledgeError(CHANGED);
    if (!row) return;
    if (selection) selection.check();
    else current();
    if (!("fact" in row) && row.action === "settings") return p.settingsScreen.open("memory");
    if (!("fact" in row) && row.action === "pause") {
      local.exclude = !local.exclude;
      local.grant = crypto.randomUUID();
      local.turns = 0;
      delete local.reviewed;
      this.cancel();
      this.recent.delete(scope.key);
      this.write(scope, local, undefined, db => {
        if (rows.head(db, target.key).rev !== state.rev) throw new KnowledgeError(CHANGED);
      });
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
      const action = selection?.action === "correct" ? "Correct" : selection?.action === "forget"
        ? await win.showWarningMessage("Forget “" + fact.topic + "”?", { modal: true, detail: details.join("\n\n") }, "Forget")
        : await win.showInformationMessage(fact.topic, { modal: true, detail: details.join("\n\n") },
        ...(enabled ? ["Correct"] : []), ...(fact.source ? ["Open source"] : []), "Forget");
      current();
      if (action === "Open source" && fact.source) {
        const source = fact.source;
        if (freshness(scope, source, this.ui.dirty()) === "Unavailable") throw new KnowledgeError("Source unavailable.");
        const line = source.line - 1;
        return void await win.showTextDocument(this.ui.api.Uri.file(path.join(scope.folder, source.file)),
          { selection: new this.ui.api.Range(line, 0, line, 0) });
      }
      if (enabled && action === "Correct") {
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
        "Project memory keeps decisions and saved-file findings here. The coding model can update or retire one obsolete item with evidence. Your edits are protected. Personal memory can save a short preference you type and share it across trusted projects in your profile. Pause it for this folder or turn it off everywhere. Up to three automatic matches go to your gateway. The coding model can also look up more entries at enabled levels in additional steps. Written rules come first, then project exceptions. Private notes still require Attach and Send.\n\nKeywords work locally. Meaning search is a separate choice per level and can cost tokens. Select the memory chip on a question for matches and reasons.\n\nAssist review is optional at each level. Every five eligible turns here, one confirmed model can receive up to five user sentences and six memories. Choose the same reviewer to combine levels. Different choices run project review only.\n\nForget removes the local memory. It cannot retract earlier requests, quoted replies or history. A future turn can learn the fact again. See Guide for limits." });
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
        current();
        if (!canSetup() || this.search.config(state.endpoint)?.grant !== embedding.grant ||
            (personal && this.ui.store.withDB(db => rows.head(db, scope.key).rev) !== local.rev)) throw new KnowledgeError(CHANGED);
        state.meaning = embedding.grant;
        this.search.retry.at = 0;
      }
    } else if (row.action === "review" && state.reviewModel) {
      state.reviewModel = "";
    } else {
      const { endpoint, origin } = this.route(p.chat);
      if (!enabled) throw new KnowledgeError(CHANGED);
      if (!on) {
        const answer = await win.showWarningMessage(personal ? "Enable personal memory across projects?" : "Enable project memory here?", { modal: true,
          detail: (personal ? "In this VS Code profile, the coding model can automatically save or correct a preference using your first sentence verbatim. An explicit cross-project reversal can remove a preference. Relevant preferences travel to other trusted projects and folders, including new ones and Windows shares. You can pause sharing in individual folders." :
            scope.root + "\n\nThe coding model can save, correct or retire project decisions and file findings here.") +
            "\n\nStored locally in plain text. Relevant memories at this level, including existing ones, go automatically to chat models at " + origin +
            ". The model can request additional entries in chat steps that can cost tokens. Replies can quote them. Keep sensitive information out. Manual notes stay separate. Read-only mode pauses memory. Assist review and meaning search at this level start off." }, "Enable");
        if (answer !== "Enable") return;
        state.endpoint = endpoint;
      } else {
        if (!canSetup()) throw new KnowledgeError("Review needs writable memory on the enabled gateway.");
        const ids = this.candidates();
        if (!ids.length) throw new KnowledgeError("No listed Assist model available. Check Settings and refresh the model list.");
        const id = await win.showQuickPick(ids, { title: "Choose an unbilled Assist model at " + origin });
        if (!id) return;
        current();
        if (await win.showWarningMessage("Confirm this model is unbilled", { modal: true,
          detail: title + "\n\nEvery five eligible turns per folder, " + id + " at " + origin +
            " can receive up to five new statements (240 characters each) and six memories. " +
            (personal ? "Review covers first-sentence preferences across trusted projects and folders. " : "Review covers decisions and findings here. A project choice can occur later in a message. ") +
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
    this.write(target, state, edit, db => {
      if (personal && rows.head(db, scope.key).rev !== local.rev) throw new KnowledgeError(CHANGED);
    });
    if (edit) return edit.next ? "Corrected" : "Removed";
  }

  /** @param {number} index */
  async inspect(index) {
    const p = this.panel;
    if (!this.enabled || !Number.isInteger(index) || p.syncChat() === "gone") return;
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
      if (!this.enabled) return;
      if (NO_RECALL.test(question) ||
          !this.ui.store.exists() || run.readOnly || this.panel.settings().readOnly ||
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
          usable[index].newer.includes(topic) || previous.updated > usable[index].started ||
          sibling(previous, state.facts, text) || !related(previous.text))) return;
      if (state.facts.some(f => f.text.toLowerCase() === text.toLowerCase() ||
          (f.pinned && f.kind === "Decision" && protects(f, text)))) return;
      turn.stage(false, previous, fact);
      turn.commit(true);
      return;
    }
    const match = /^DROP ([1-6]) KEEP ([1-6])$/.exec(reply.content.trim());
    if (!match || match[1] <= match[2]) return;
    const older = facts[Number(match[1]) - 1], newer = facts[Number(match[2]) - 1];
    // Shared nouns alone can hide different values or sibling topics.
    const normalized = (/** @type {string} */ s) => (s.toLowerCase().match(/[\p{L}\p{N}_]+(?:[.][\p{L}\p{N}_]+)*|[;,|]/gu) || [])
      .filter(w => !/^(?:a|the|we|our|my|i|use|uses|now|always)$/.test(w)).join(" ");
    if (!older || !newer || older.kind !== newer.kind || older.source?.file !== newer.source?.file ||
        !normalized(older.text) || normalized(older.text) !== normalized(newer.text)) return;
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
    this.control = owner.control.signal;
    this.indicator = owner.page.context;
    this.run = run;
    this.scope = scope;
    this.state = state;
    this.recipient = recipient;
    this.client = owner.panel.client();
    if (!owner.connections.has(this.client)) owner.connections.set(this.client, crypto.randomUUID());
    this.connection = owner.connections.get(this.client);
    this.index = run.chat.messages.length;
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
    this.steered = false;
    this.noRecall = false;
    const previous = run.chat.messages.slice(run.chat.compaction?.through || 0).findLast((/** @type {any} */ m) => m.role === "user" && !m.meta?.resume)?.meta?.recall;
    this.outcome = !this.optOut && previous?.route === digest(recipient) && previous.binding === scope.binding &&
      previous.grants === this.grants() && typeof previous.change === "string" ? previous.change : "";
    const assist = JSON.parse(recipient).assist;
    this.learning = this.optOut ? "" : [MEMORY.instructions, project && TEXTS.learn, profile && TEXTS.learnPersonal,
      assist && MEMORY.assist, assist && MEMORY.commit, MEMORY.shortcut].filter(Boolean).join("\n");
    const global = question.replace(GENERAL, "").replace(/^[ ,]+/, "");
    const screened = text || (profile && GENERAL.test(question) && withdrawal(question) &&
      !LOCAL.test(global) && !RESTRICTED.test(global) && !/[.!]\s/.test(global) &&
      (preference(question) || (/^(?:drop|retire|remove|forget|stop)\b/i.test(global) &&
        !/\b(?:in|for|at|on|within)\b/i.test(global))) ? question : "");
    /** @type {Candidate|null} */
    this.input = screened ? { id: run.id, binding: scope.binding, index: run.chat.messages.length, hash: digest(question), text: screened, personal: personal || !text, started: Date.now(), newer: [] } : null;
    this.evidence = text && (personal ? this.reviewPersonal : this.reviewProject) ? this.input : null;
    /** @type {Map<string,Source>} */
    this.sources = new Map();
    /** @type {any} */
    this.proposal = undefined;
    /** @type {any} */
    this.response = null;
    /** @type {Fact[]} */
    this.requested = [];
    /** @type {Map<string,Fact>} */
    this.issued = new Map();
    /** @type {Map<string,string>} */
    this.outputs = new Map();
    /** @type {Fact[]} */
    this.wireFacts = [];
    this.schemaChars = 0;
    this.sentChars = 0;
    this.status = "";
    this.staged = "";
    this.done = false;
    this.continued = false;
    this.operated = false;
    this.memorySteps = 0;
    this.memoryRejected = 0;
    this.memoryMisses = 0;
    /** @type {Set<string>} */
    this.seenMisses = new Set();
    /** @type {Set<Fact>} */
    this.lookedUp = new Set();
    this.suspended = false;
    this.finished = false;
    this.interrupted = false;
    /** @type {Source|undefined} */
    this.retirementSource = undefined;
    this.question = question;
    this.lookup = lookup;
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
      if (this.control.aborted || this.steered) return;
      const previous = this.findSource(shown);
      const shownKey = sourcePathKey(shown);
      for (const existing of [...this.sources.keys()]) {
        if (existing === shown || (shownKey && sourcePathKey(existing) === shownKey)) {
          this.sources.delete(existing);
          this.outputs.delete(existing);
        }
      }
      if (this.stale && (this.stale.shown === shown || (shownKey && sourcePathKey(this.stale.shown) === shownKey))) this.stale = undefined;
      try {
        if (this.sources.size >= 12 || text.length > 2 * 1024 * 1024) return;
        const source = snapshot(scope, full, start, owner.ui.dirty(), text);
        this.sources.set(shown, source);
        this.outputs.set(shown, output);
        if (previous?.source.hash !== source.hash || previous.output !== output) this.noteProgress(true);
        if (!this.optOut && !this.stale && this.matches.length < 3) {
          const outdated = (/** @type {Fact} */ f) => !f.pinned && f.source?.file === source.file && f.source.hash !== source.hash;
          const fact = this.relevant.find(outdated) || this.state.facts.find(outdated);
          if (fact) this.stale = { fact, source, shown, output };
        }
      } catch { /* unavailable evidence */ }
    };
  }

  grants() { return digest(JSON.stringify([this.state.rev, this.profile?.rev])); }

  revision() { return [this.state.rev, this.state.epoch, this.profile?.rev, this.profile?.epoch].join(":"); }

  /** @param {Fact} fact */
  isPersonal(fact) { return this.preferences.has(fact); }

  reviewFacts() {
    return [...(this.reviewProject ? this.state.facts : []), ...(this.reviewPersonal && this.profile ? this.profile.facts : [])];
  }

  /** @param {AbortSignal} signal */
  async recall(signal) {
    if (this.control.aborted || !this.owner.enabled) return;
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
            const result = await owner.search.match(question, entries, config, AbortSignal.any([signal, this.control]), (batch, db) =>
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
    if (this.control.aborted || !this.owner.enabled) return;
    // Resolve exact versions on demand. No question, excerpt or vector in the receipt.
    const matches = this.matches.map(f => ({ personal: this.isPersonal(f), version: f.rev, reason: this.reasons.get(f) }));
    this.receipt = { binding: this.scope.binding, route: digest(this.recipient), grants: this.grants(), mode, matches, change: "", saved: /** @type {typeof matches[number]|undefined} */ (undefined) };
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
    this.matches = [];
    const fresh = this.checkSources();
    for (const { fact: f } of ranked) {
      if (!fresh(f)) continue;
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
    if (this.control.aborted) throw new KnowledgeError(CHANGED);
    const { scope, state, profile } = this;
    const local = rows.head(db, scope.key);
    const personal = profile && rows.head(db, PROFILE.key);
    if (local.rev !== state.rev || profile?.rev !== personal?.rev ||
        !rows.unchanged(db, scope.key, used.filter(f => !this.isPersonal(f))) ||
        !rows.unchanged(db, PROFILE.key, used.filter(f => this.isPersonal(f)))) throw new KnowledgeError(CHANGED);
    return { local, personal };
  }

  /** Delivery changes the task. No part of a steer or later tool output
   * is evidence for a save. Keep checking existing rows for read access.
   * @param {string} text */
  steer(text) {
    this.steered = true;
    this.noRecall ||= NO_RECALL.test(text);
    this.edit = undefined;
    this.stale = undefined;
    this.proposal = undefined;
    this.evidence = null;
    this.sources.clear();
    this.outputs.clear();
    this.lookedUp.clear();
    this.noteProgress(true);
    this.status = MEMORY.steer;
  }

  /** Successful tools break a rejection streak. New evidence also resets the
   * longer bound on repeated lookups of the same rows. @param {boolean} [fresh] */
  noteProgress(fresh = false) {
    if (fresh) this.memorySteps = 0;
    this.memoryRejected = 0;
    this.memoryMisses = 0;
    this.seenMisses.clear();
    if (this.suspended && this.memorySteps < MEMORY_STEP_LIMIT) this.suspended = false;
  }

  /** Match a model-supplied relative path against verified read_file sources within this scope.
   * Rejects traversal, absolute/UNC, and ambiguous paths. @param {string} file */
  findSource(file) {
    if (typeof file !== "string" || !file) return null;
    const direct = this.sources.get(file);
    if (direct) return { key: file, source: direct, output: this.outputs.get(file) || "" };
    const want = sourcePathKey(file);
    if (!want) return null;
    /** @type {{key:string, source:Source, output:string} | null} */
    let found = null;
    for (const [shown, source] of this.sources.entries()) {
      if (sourcePathKey(shown) === want || sourcePathKey(source.file) === want) {
        if (found && found.source.file !== source.file) return null; // ambiguous
        found = { key: shown, source, output: this.outputs.get(shown) || "" };
      }
    }
    return found;
  }

  /** @param {Fact[]} [extra] */
  current(review = false, extra = []) {
    try {
      const p = this.owner.panel, chat = this.run.chat;
      const settings = p.settings();
      if (this.control.aborted || settings.automaticMemory !== true || settings.readOnly) return false;
      if (this.meaning && this.owner.search.config(this.project ? this.state.endpoint : this.profile?.endpoint || "")?.grant !== this.meaning) return false;
      if (this.noRecall || this.client !== p.client() || this.owner.route(chat).recipient !== this.recipient ||
          p.store.removed.has(chat.id) || p.store.changedElsewhere(chat.id) || (review && !p.store.currentOnDisk(chat.id)) ||
          !this.owner.ui.choices(chat, true).some(s => s.binding === this.scope.binding)) return false;
      const used = [...(review ? this.reviewing || [] : []), ...extra];
      if (review && !used.every(this.checkSources(used.length))) return false;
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
      const used = this.reviewing ?? (edit?.old ? [edit.old] : []);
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
      if (!review && this.reviewer && !this.optOut) {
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
      owner.page.activity(this, edit.next ? edit.old ? "Corrected" : "Saved" : "Removed");
      const target = edit.personal && profile ? profile : state;
      target.facts = target.facts.filter(f => f !== edit.old);
      if (edit.next) {
        target.facts.unshift(edit.next);
        if (edit.personal) this.preferences.add(edit.next);
      }
      this.edit = undefined;
    }
  }

  /** @param {Fact} f */
  ref(f) {
    return digest(JSON.stringify([this.scope.binding, this.grants(), this.recipient, this.isPersonal(f), f.id, f.rev])).slice(0, 16);
  }

  // Upper bound for the private portion of the Tool request before choosing a cut.
  estimateChars() {
    if (this.control.aborted || this.noRecall) return 0;
    const facts = [...new Set([...this.matches, ...(this.stale ? [this.stale.fact] : []), ...this.requested])];
    return this.render(facts).length + TEXTS.memory.length + MEMORY.afterTool.length + 4 + (this.learning ? JSON.stringify(MEMORY_TOOLS).length : 0)
      + (this.response ? JSON.stringify(this.response).length : 0);
  }

  /** @param {string} context */
  key(context) {
    const chat = this.run.chat;
    return digest(JSON.stringify([chat.id, chat.compaction?.through || 0, this.owner.panel.settings().assistSessionBlock,
      this.connection, this.scope.binding, this.recipient, this.grants(), context]));
  }

  /** A stale finding may be shown only for verification against a fresh parent read.
   * @param {Fact} f */
  verified(f) {
    return this.stale?.fact === f
      ? freshness(this.scope, this.stale.source, this.owner.ui.dirty()) === "Unchanged"
      : this.fresh(f);
  }

  // Re-evaluate each visible row on every step. An edit to one source
  // must not disable operations or remove unrelated decisions.
  view() {
    if (this.control.aborted || this.noRecall) return null;
    const pool = [...new Set([...this.matches, ...(this.stale ? [this.stale.fact] : []), ...this.requested])];
    const current = pool.filter(f => this.verified(f));
    if (this.current(false, current)) return current;
    // A concurrent correction can retire one of the displayed versions.
    // Never retarget a handle or drop the other rows along with it.
    if (!this.current()) return null;
    return current.filter(f => this.current(false, [f]));
  }

  /** @param {Fact[]} facts */
  render(facts) {
    const context = facts.map(f => {
      const row = { ...describe(f, this.isPersonal(f)), ref: this.ref(f), scope: this.isPersonal(f) ? "personal" : "project" };
      if (this.stale?.fact === f) return { ...row, kind: "Outdated finding", path: this.stale.shown };
      return row;
    });
    return [context.length && JSON.stringify(context), this.learning].filter(Boolean).join("\n");
  }

  context() {
    const facts = this.view();
    this.wireFacts = facts || [];
    if (!facts) return "";
    const body = this.render(facts);
    return body ? TEXTS.memory + "\n" + body : "";
  }

  /** Whether this active turn is currently offering native MEMORY_TOOLS on Tool requests. */
  activeNativeTools() {
    return !this.control.aborted && !this.noRecall && !this.suspended && !!this.learning && this.current();
  }

  /** Only a matching held session can cover a row. Prose (even an
   * exact quote) carries neither scope nor version. view() merges reads
   * with automatic matches by identity before rendering the wire copy.
   * @param {any} request @param {string} context */
  prepare(request, context) {
    this.proposal = undefined;
    const response = this.response;
    this.response = null;
    this.sentChars = this.schemaChars = 0;
    if (!context && !response) return request;
    const facts = this.wireFacts;
    if (this.stale && facts.includes(this.stale.fact) && this.receipt && !this.receipt.mode.includes("outdated finding"))
      this.receipt.mode += " · outdated finding supplied for verification after reading its source";
    const messages = request.messages.slice();
    let suffix = request.session ? (this.continued ? "" : this.learning) : context;
    // Keep the held-session identity tied to its actual rows. A steer
    // changes allowed operations without evicting that identical context.
    if (this.suspended && this.learning) {
      suffix = request.session ? "" : (context.endsWith(this.learning) ? context.slice(0, -this.learning.length).trimEnd() : context);
    } else if (this.steered && this.learning) {
      suffix = (request.session ? "" : context.slice(0, -this.learning.length))
        + MEMORY.steer + (request.assist ? "\n" + MEMORY.lookup : "");
    }
    if (this.outcome && (!request.session || !this.continued)) suffix += (suffix ? "\n" : "") + MEMORY.saved + " · " + this.outcome;
    const native = !request.assist && !!this.learning && !this.suspended;
    // Keep all 3 MEMORY_TOOLS across a mid-turn steer so the Tool prefix stays stable; learn() still refuses commits with MEMORY.steer.
    const tools = MEMORY_TOOLS;
    if (response) {
      if (native && response.call) protocol.exchange(messages, response.call, response.result);
      else suffix += (suffix ? "\n" : "") + MEMORY.result + " · " + response.result;
    }
    if (suffix) {
      // Append only on the outbound copy, after any transient native pair.
      // Earlier reads and signed calls can remain byte-for-byte reusable.
      const i = messages.findLastIndex((/** @type {any} */ m) => m.role === "user" || m.role === "tool");
      const m = messages[i];
      const extra = "\n\n" + (m.role === "tool" ? MEMORY.afterTool + "\n" : "") + suffix;
      this.sentChars = extra.length;
      messages[i] = { ...m, content: Array.isArray(m.content) ? [...m.content, { type: "text", text: extra }] : m.content + extra };
    }
    if (native && response?.call) this.sentChars += JSON.stringify(response).length;
    this.schemaChars = native ? JSON.stringify(tools).length : 0;
    return { ...request, messages, ...(native ? { tools: [...request.tools, ...tools] } : {}), beforeSend: () => {
      if (!this.current(false, facts) || !facts.every(f => this.verified(f)) ||
          !this.owner.panel.store.currentOnDisk(this.run.id)) throw new KnowledgeError("Automatic memory or its source changed before sending. Choose Resume to continue without memory.");
      request.beforeSend?.();
    }, onDispatch: () => {
      if (facts.length && !this.issued.size) this.owner.page.activity(this, "Read");
      for (const f of facts) this.issued.set(this.ref(f), f);
      request.onDispatch?.();
    } };
  }

  /** @param {any} reply @param {boolean} offered @param {boolean} native */
  extract(reply, offered, native) {
    this.continued = true;
    const clean = protocol.extract(reply, offered && !this.control.aborted && !!this.learning && !this.suspended, native);
    this.interrupted = /^(?:length|max_tokens|max_output_tokens|truncated)$/i.test(reply.finishReason);
    if (this.interrupted && clean !== reply) this.status = MEMORY.invalid;
    this.proposal = clean.proposal;
    return clean;
  }

  /** @param {Fact} f */
  overridden(f) {
    if (!this.isPersonal(f)) return false;
    const chat = this.run.chat;
    const explicit = this.owner.panel.promptContext({ ...chat, agentsSeen: [...(chat.agentsSeen || [])] }, true);
    const rules = subjects([explicit.rules, ...(explicit.instructions || []).map(i => i.text)].join("\n"));
    const subject = subjects(f.text);
    if (subject.has("powershell")) subject.delete("windows");
    if ([...subject].some(t => rules.has(t))) return true;
    return this.project && this.state.facts.some(d => d.kind === "Decision" &&
      (d.topic === f.topic || overlap(subject, d.topic + " " + d.text).length));
  }

  /** @param {string} name @param {any} input */
  lookupRows(name, input) {
    const { scope, ref, topic, query, offset = 0 } = input;
    const read = name === "memory_read";
    if (read && (!!topic === !!ref)) return MEMORY.invalid;
    if ((scope === "project" && !this.project) || (scope === "personal" && !this.profile)) return MEMORY.unavailable;
    const pool = [...(this.project && scope !== "personal" ? this.state.facts : []),
      ...(scope !== "project" && this.profile ? this.profile.facts : [])];
    const words = terms(query || "");
    // Include short identifiers in explicit lookup without widening auto recall.
    const short = !read && /^[a-z0-9]{2}$/i.test(query) && new RegExp("\\b" + query + "\\b", "i");
    const matches = pool.map(f => {
      const haystack = f.topic + " " + f.text + " " + (f.source?.file || "");
      const score = read ? Number(ref ? ref === this.ref(f) : topic === f.topic) :
        f.topic === query.toLowerCase() ? 1000 : short ? Number(short.test(haystack)) : overlap(words, haystack).length;
      return { f, score };
    }).filter(x => x.score).sort((a, b) => b.score - a.score ||
      Number(this.isPersonal(a.f)) - Number(this.isPersonal(b.f)) || b.f.updated - a.f.updated);
    this.requested = [];
    const page = matches.slice(offset, offset + 3);
    if (!page.length) return ref ? MEMORY.conflict : MEMORY.missing;
    const result = [];
    for (const { f } of page) {
      if (!this.current(false, [f])) return MEMORY.conflict;
      if (this.overridden(f)) {
        result.push(MEMORY.shadow);
        if (!(scope === "personal" && this.input?.personal && GENERAL.test(this.input.text))) continue;
      }
      if (!this.verified(f)) {
        if (this.steered) { result.push(MEMORY.unavailable); continue; }
        // Explicit requests can verify a finding even with all three auto slots full.
        const read = [...this.sources].find(([, source]) => !f.pinned && source.file === f.source?.file &&
          freshness(this.scope, source, this.owner.ui.dirty()) === "Unchanged");
        if (!read || this.stale) { result.push(MEMORY.stale); continue; }
        this.stale = { fact: f, shown: read[0], source: read[1], output: this.outputs.get(read[0]) || "" };
      }
      this.requested.push(f);
      result.push(this.ref(f));
    }
    return MEMORY.found + " " + result.join(", ");
  }

  /** @param {any} step */
  operate(step) {
    this.operated = true;
    this.memorySteps++;
    const staged = this.staged;
    let result = step.problem || MEMORY.invalid;
    try {
      if (!this.current() || !this.owner.panel.store.currentOnDisk(this.run.id)) result = MEMORY.unavailable;
      else if (!step.problem) result = step.name === "memory_commit" ? this.learn(step.input, true) : this.lookupRows(step.name, step.input);
    } catch { result = MEMORY.unavailable; }
    if (result.startsWith(MEMORY.found)) {
      const fresh = this.requested.some(f => !this.lookedUp.has(f));
      for (const f of this.requested) this.lookedUp.add(f);
      this.noteProgress(fresh);
    } else if (result === MEMORY.staged) {
      this.noteProgress(this.staged !== staged);
    } else if (result === MEMORY.missing) {
      const sig = digest(JSON.stringify([step.name, step.input]));
      if (!this.seenMisses.has(sig) && this.memoryMisses < MEMORY_DISTINCT_MISSES) {
        this.seenMisses.add(sig);
        this.memoryMisses++;
      } else {
        this.memoryRejected++;
      }
    } else {
      this.memoryRejected++;
    }
    if (this.memoryRejected >= MEMORY_REJECT_LIMIT || this.memorySteps >= MEMORY_STEP_LIMIT) {
      this.suspended = true;
      this.response = { result: `${result} ${MEMORY.suspended}`, call: null };
    } else {
      this.response = { result, call: result === MEMORY.conflict || result === MEMORY.unavailable ? null : step.call };
    }
    if (step.name === "memory_commit" && !this.edit) this.status = result;
  }

  /** Only user words cross projects, even for the topic. A background
   * correction without a directly targeted ref must still overlap.
   * @param {Candidate} entry @param {string} proposed @param {Fact[]} visible */
  savePreference(entry, proposed, visible, targeted = false) {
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
        (previous && (previous.pinned || previous.updated > entry.started || !visible.includes(previous) || (!targeted && !related(previous)))) ||
        facts.some(f => f.text.toLowerCase() === text.toLowerCase() ||
          (f.pinned && protects(f, text)))) return;
    return this.stage(true, previous, fact);
  }

  /** Both the final-answer shortcut and explicit calls stage through here.
   * @param {any} input @param {boolean} checked Caller just checked the scope and grants synchronously. */
  learn(input, checked = false) {
    if (this.steered) return MEMORY.steer;
    if (this.optOut || !input) return MEMORY.invalid;
    const { action, scope, ref, path: file, text, evidence } = input;
    const personal = scope === "personal";
    const state = personal ? this.profile : this.project ? this.state : undefined;
    if (!state) return MEMORY.unavailable;
    const create = action === "create", remove = action === "retire";
    if ((!create && !remove && action !== "replace") || (create ? !TOPIC.test(input.topic || "") || ref : !ref || input.topic) ||
        (remove && text) || (!remove && evidence) || (personal && (text || file || evidence))) return MEMORY.invalid;
    const observed = file ? this.findSource(file) : null;
    const key = digest(JSON.stringify([scope, action, ref, input.topic, text, observed?.source.file || file, evidence]));
    if (this.edit) {
      if (this.edit.old && !this.current(false, [this.edit.old])) return MEMORY.conflict;
      return this.staged === key ? MEMORY.staged : MEMORY.busy;
    }
    const old = ref && this.issued.get(ref);
    const topic = old?.topic || input.topic;
    if (!create && (!old || !state.facts.includes(old))) return MEMORY.conflict;
    if ((!checked || !create) && !this.current(false, old ? [old] : [])) return MEMORY.conflict;
    if (old?.pinned) return MEMORY.protected;
    const existing = state.facts.find(f => f.topic === topic);
    const sentence = this.question.split(/(?<=[.!])\s+/, 1)[0];
    const message = this.run.chat.messages[this.index];
    if (message?.role !== "user" || message.meta?.typed !== this.question ||
        message.meta?.personalNote || message.meta?.attachments?.length || privateData(this.question)) return MEMORY.evidence;
    const parts = !personal && (!file || (remove && !evidence)) ? statements(this.question) : [];
    const limit = restriction(this.question);
    if (old && (personal ? sibling(old, state.facts, sentence) : parts.some(s => sibling(old, state.facts, s)))) return MEMORY.evidence;
    const source = observed?.source || null;
    const output = observed?.output || "";
    if (file && (!source || freshness(this.scope, source, this.owner.ui.dirty()) !== "Unchanged" ||
        (old && old.source?.file !== source.file))) return MEMORY.evidence;
    if (old && !file && !(remove ? this.verified(old) : this.fresh(old))) return MEMORY.stale;
    if (remove) {
      if (evidence) {
        if (!file || !withdraws(evidence, old) ||
            !output.split("\n").some(line => line.replace(/^\d+\t\s*(?:(?:\/\/|#)\s*)?/, "").trim() === evidence)) return MEMORY.evidence;
      } else if (personal) {
        if (!GENERAL.test(sentence) || !this.input?.personal || !this.owner.eligible(this.input) ||
            !withdraws(sentence, old)) return MEMORY.personalRetire;
      } else if ((limit && restriction(old.text) !== limit) || !parts.some(s => withdraws(s, old, state.facts)) ||
          parts.some(s => !WITHDRAW.test(s) && CHOICE.test(s.replace(/^now[ ,]+/i, "")))) return MEMORY.evidence;
      this.retirementSource = source || (this.stale?.fact === old ? this.stale.source : old.source) || undefined;
      this.stage(personal, old);
    } else if (personal) {
      if (!this.input?.personal || !this.owner.eligible(this.input) || !assertion(sentence) || WITHDRAW.test(sentence)) return MEMORY.evidence;
      if (existing?.text === this.input.text) return MEMORY.unchanged;
      if (create && existing) return MEMORY.conflict;
      if (!this.savePreference(this.input, topic, old ? [old] : [], !!old)) return MEMORY.evidence;
    } else {
      if (!text || (old && !!old.source !== !!source)) return MEMORY.invalid;
      const fact = { topic, kind: source ? "Finding" : "Decision", text: text.trim(), source: source || null, updated: Date.now() };
      if (!valid(fact) || UNCERTAIN.test(text)) return MEMORY.evidence;
      if (existing?.text.toLowerCase() === fact.text.toLowerCase() && existing?.source?.hash === source?.hash) return MEMORY.unchanged;
      if (create && existing) return MEMORY.conflict;
      if (state.facts.some(f => f.pinned && protects(f, fact.text))) return MEMORY.protected;
      if (state.facts.some(f => f !== old && f.text.toLowerCase() === fact.text.toLowerCase())) return MEMORY.unchanged;
      if (source) {
        if (!overlap(terms(output), text).length) return MEMORY.evidence;
      } else {
        if ((limit && restriction(text) !== limit) ||
            !parts.some(s => grounded(s, text, old))) return MEMORY.evidence;
      }
      this.stage(false, old, fact);
    }
    this.staged = key;
    return MEMORY.staged;
  }

  finish(interruption = "") {
    if (!this.receipt || this.optOut || this.finished || this.control.aborted) return;
    this.finished = true;
    const proposed = this.proposal !== undefined || this.edit || this.status;
    // A recall-only turn without a reviewer has no receipt change or clock to commit.
    if (!proposed && !this.reviewer) return;
    if (!interruption && this.steered) interruption = "message changed";
    if (interruption || this.interrupted || !this.done) {
      if (!proposed) return;
      const reason = this.interrupted ? "cut off" : interruption || "step limit";
      this.receipt.change = "Not saved · " + reason;
      return true;
    }
    try {
      if (!this.current() || !this.owner.panel.store.currentOnDisk(this.run.id)) throw new KnowledgeError(CHANGED);
      if (this.proposal !== undefined) {
        try { this.status = this.learn(this.proposal, true); } catch { this.status = MEMORY.invalid; }
      }
      const { edit } = this;
      if (proposed && !edit) this.evidence = null;
      if (edit || this.reviewer) {
        if ((edit?.next && !this.fresh(edit.next)) || (this.retirementSource &&
            freshness(this.scope, this.retirementSource, this.owner.ui.dirty()) !== "Unchanged"))
          throw new KnowledgeError(CHANGED);
        const before = this.revision();
        this.commit();
        if (before === this.revision()) this.owner.schedule(this, before, edit?.next || edit?.old);
      }
      if (edit?.next) this.receipt.saved = { personal: edit.personal, version: edit.next.rev, reason: "Saved this turn" };
      if (proposed) this.receipt.change = edit
        ? (edit.personal ? "Personal" : "Project") + (edit.next ? edit.old ? " updated" : " saved" : " removed")
        : "Skipped · " + (this.status === MEMORY.conflict ? "version conflict" : this.status === MEMORY.unchanged ? "already current"
          : this.status === MEMORY.protected ? "protected" : this.status === MEMORY.invalid ? "invalid request" : "insufficient evidence");
    } catch {
      if (proposed) this.receipt.change = "Not saved · memory changed or unavailable";
    }
    return !!this.receipt.change;
  }

}

module.exports = { ProjectMemory, MemoryTurn };
