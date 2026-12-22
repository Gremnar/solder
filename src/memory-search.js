// @ts-check
"use strict";
// Reuse the docs vector codec and gateway, never its index, query cache or shared folder.
const { normalised, vectorProblem, packShared, unpackShared, MAX_DIMS } = require("./docs.js");
const { digest } = require("./knowledge.js");

/** @typedef {import("node:sqlite").DatabaseSync} DB */
/** @typedef {{scope:string, text:string}} Entry */
/** @param {DB} db */
function ensure(db) {
  db.exec("CREATE TABLE IF NOT EXISTS memory_vectors(scope TEXT, id TEXT, data BLOB CHECK(length(data)<66000), PRIMARY KEY(scope,id)) STRICT");
}

/** @param {string} grant @param {string} text */
function id(grant, text) { return digest(grant + text); }

/** Same transaction as the edit, Forget or revocation. @param {DB} db @param {string} scope
 * @param {{meaning?:string, facts:{text:string}[]}} state */
function prune(db, scope, state) {
  ensure(db);
  const keys = state.meaning ? state.facts.map(f => id(state.meaning || "", f.text)) : [];
  db.prepare("DELETE FROM memory_vectors WHERE scope=? AND id NOT IN (" + keys.map(() => "?").join(",") + ")").run(scope, ...keys);
}

class MemorySearch {
  /** @param {import("./knowledge-ui.js").KnowledgeUI} ui */
  constructor(ui) {
    this.ui = ui;
    this.busy = false;
    this.next = 0;
    this.retry = { grant: "", at: 0 };
  }

  /** Bind consent and vectors to both the exact gateway route and the chosen model.
   * @param {string} endpoint */
  config(endpoint) {
    const panel = this.ui.panel;
    const setting = panel.memoryModel();
    if (!setting) return;
    const client = panel.client();
    const url = client.embeddingsEndpoint || client.sibling("embeddings", "an embeddings endpoint");
    const origin = new URL(url).origin;
    if (digest(client.endpoint) !== endpoint || origin !== new URL(client.endpoint).origin) return;
    return { ...setting, origin, grant: digest(JSON.stringify([endpoint, url, setting.model])) };
  }

  /** One bounded foreground call. Never retry, queue behind another question or persist a query vector.
   * @param {string} question @param {Entry[]} entries @param {{grant:string,model:string,floor:number,locked?:boolean}} config
   * @param {AbortSignal} stop @param {(checkSources?:boolean)=>boolean} current */
  async match(question, entries, config, stop, current) {
    const { store, panel } = this.ui;
    const { grant, model, floor } = config;
    if (this.busy) return "another search is running";
    if (this.retry.grant === grant && this.retry.at > Date.now()) return "embeddings cooling down";
    const input = [question.slice(0, 2000)];
    /** @type {Map<string, number>} */
    const missing = new Map();
    const rows = store.withDB(db => {
      ensure(db);
      const read = db.prepare("SELECT data FROM memory_vectors WHERE scope=? AND id=?");
      return entries.map(({ scope, text }) => {
        const key = id(grant, text);
        const row = read.get(scope, key);
        const bytes = row && unpackShared(Buffer.from(/** @type {Uint8Array} */ (row.data)), 1)?.[0];
        const vector = bytes && new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
        if (!vector && !missing.has(text)) missing.set(text, input.push(text) - 1);
        return { scope, key, text, vector };
      });
    });
    const tools = panel.tools;
    const budget = tools.embedFree() && !config.locked ? null : tools.embedBudget();
    const estimate = input.reduce((n, s) => n + Math.ceil(s.length / 4), 0);
    const rate = budget ? tools.embedRateSetting() : 0;
    if (tools.isExhausted?.()) return "embedding budget";
    if (rate && (estimate > rate || Date.now() < this.next)) return "embedding pace";
    const settle = budget?.reserveSearch(tools.embedBudgetSetting(), estimate, !!config.locked);
    if (budget && !settle) return "embedding budget";
    const signal = AbortSignal.any([stop, AbortSignal.timeout(1800)]);
    this.busy = true;
    let tokens = 0;
    try {
      if (signal.aborted || !current()) return "memory changed";
      tokens = estimate;
      const timeout = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      const result = await Promise.race([tools.embedder(model, input, signal, true), timeout]);
      if (Number.isSafeInteger(result.tokens) && result.tokens > 0) tokens = result.tokens;
      if (signal.aborted || !current(true)) return "memory changed";
      if (vectorProblem(result.vectors, input.length, 0) || result.vectors[0].length > MAX_DIMS) return "invalid embeddings";
      const vectors = result.vectors.map(normalised);
      if (vectors.some((/** @type {Float32Array} */ v) => !v.some(Boolean))) return "invalid embeddings";
      const query = vectors[0];
      /** @type {Map<string, number>} */
      const scores = new Map();
      for (const { text, vector } of rows) {
        if (vector && vector.length !== query.length) return "model resized · turn meaning off and on";
        const v = vector || vectors[/** @type {number} */ (missing.get(text))];
        let score = 0;
        for (let i = 0; i < query.length; i++) score += query[i] * v[i];
        if (score >= floor) scores.set(text, Math.min(score, 1));
      }
      if (missing.size) store.withDB(db => {
        db.exec("BEGIN IMMEDIATE");
        // Another window may have revoked, edited or forgotten an entry in flight.
        if (!current()) throw new Error("Memory changed");
        const save = db.prepare("INSERT OR REPLACE INTO memory_vectors VALUES (?,?,?)");
        for (const { scope, key, vector, text } of rows) {
          if (!vector) save.run(scope, key, packShared([Buffer.from(vectors[/** @type {number} */ (missing.get(text))].buffer)]));
        }
        db.exec("COMMIT");
      });
      return { scores, indexed: missing.size, tokens, estimated: !(result.tokens > 0) };
    } catch (error) {
      const billed = /** @type {any} */ (error)?.tokens;
      if (Number.isSafeInteger(billed) && billed > 0) tokens = billed;
      const retry = /** @type {any} */ (error)?.retryAfterMs;
      if (!stop.aborted && (signal.aborted || retry || /** @type {any} */ (error)?.transient)) {
        this.retry = { grant, at: Date.now() + Math.max(30000, retry || 0) };
      }
      return stop.aborted ? "stopped" : signal.aborted ? "timed out" : "embeddings unavailable";
    } finally {
      this.busy = false;
      if (rate) this.next = Date.now() + Math.ceil(tokens * 60000 / rate);
      settle?.(tokens);
    }
  }
}

module.exports = { MemorySearch, prune };
