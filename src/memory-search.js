// @ts-check
"use strict";
// Reuse the docs vector codec and gateway, never its index, query cache or shared folder.
const { normalised, vectorProblem, packShared, unpackShared, MAX_DIMS } = require("./docs.js");
const { digest } = require("./knowledge.js");

/** @typedef {import("./memory-store.js").Fact} Fact */
/** @typedef {{scope:string, fact:Fact}} Entry */
class MemorySearch {
  /** @param {import("./knowledge-ui.js").KnowledgeUI} ui */
  constructor(ui) {
    this.ui = ui;
    this.busy = false;
    this.next = 0;
    this.cursor = 0;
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
   * @param {AbortSignal} stop @param {(facts:Fact[], db?:import("node:sqlite").DatabaseSync)=>boolean} current @param {(fact:Fact)=>boolean} fresh */
  async match(question, entries, config, stop, current, fresh) {
    const { store, panel } = this.ui;
    const { grant, model, floor } = config;
    if (this.busy) return "another search is running";
    if (this.retry.grant === grant && this.retry.at > Date.now()) return "embeddings cooling down";
    const input = [question.slice(0, 2000)];
    /** @type {Map<string, number>} */
    const missing = new Map();
    const rows = store.withDB(db => {
      const read = db.prepare("SELECT id,data FROM memory_vectors WHERE scope=?");
      const cached = new Map();
      for (const key of new Set(entries.map(e => e.scope))) {
        for (const row of read.iterate(key)) {
          const bytes = unpackShared(Buffer.from(/** @type {Uint8Array} */ (row.data)), 1)?.[0];
          if (bytes) cached.set(key + row.id, new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4));
        }
      }
      return entries.map(({ scope, fact }) => ({ scope, fact, vector: cached.get(scope + fact.id) }));
    });
    // Skip unavailable sources without letting a long stale prefix starve later
    // batches. Only vectors persist, the scan position is a per-window hint.
    const batch = [];
    let checks = 32, eligible = false, pending = false;
    const start = this.cursor % rows.length;
    this.cursor = 0;
    for (let i = 0; i < rows.length; i++) {
      const pos = (start + i) % rows.length;
      const { fact, vector } = rows[pos];
      if (vector && eligible) continue;
      if (batch.length >= 32 || (fact.source && checks-- <= 0)) {
        if (!pending) this.cursor = pos;
        pending = true;
        continue;
      }
      if (!fresh(fact)) continue;
      eligible = true;
      if (vector) continue;
      batch.push(fact);
      if (!missing.has(fact.text)) missing.set(fact.text, input.push(fact.text) - 1);
    }
    if (!eligible) return "nothing current to index";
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
      if (signal.aborted || !current(batch)) return "memory changed";
      tokens = estimate;
      const timeout = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      const result = await Promise.race([tools.embedder(model, input, signal, true), timeout]);
      if (Number.isSafeInteger(result.tokens) && result.tokens > 0) tokens = result.tokens;
      if (signal.aborted || !current(batch)) return "memory changed";
      if (vectorProblem(result.vectors, input.length, 0) || result.vectors[0].length > MAX_DIMS) return "invalid embeddings";
      const vectors = result.vectors.map(normalised);
      if (vectors.some((/** @type {Float32Array} */ v) => !v.some(Boolean))) return "invalid embeddings";
      const query = vectors[0];
      /** @type {Map<string, number>} */
      const scores = new Map();
      for (const { fact: { text }, vector } of rows) {
        if (!vector && !missing.has(text)) continue;
        if (vector && vector.length !== query.length) return "model resized · turn meaning off and on";
        const v = vector || vectors[/** @type {number} */ (missing.get(text))];
        let score = 0;
        for (let i = 0; i < query.length; i++) score += query[i] * v[i];
        if (score >= floor) scores.set(text, Math.min(score, 1));
      }
      if (missing.size) store.withDB(db => {
        db.exec("BEGIN IMMEDIATE");
        // Another window may have revoked, edited or forgotten an entry in flight.
        if (signal.aborted || !current(batch, db)) throw new Error("Memory changed");
        const save = db.prepare("INSERT OR REPLACE INTO memory_vectors VALUES (?,?,?)");
        for (const { scope, fact, vector } of rows) {
          if (!vector && batch.includes(fact)) save.run(scope, fact.id || "", packShared([Buffer.from(vectors[/** @type {number} */ (missing.get(fact.text))].buffer)]));
        }
        db.exec("COMMIT");
      });
      return { scores, pending, indexed: missing.size, tokens, estimated: !(result.tokens > 0) };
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

module.exports = { MemorySearch };
