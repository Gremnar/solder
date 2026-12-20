// @ts-check
"use strict";
/**
 * Scripted sessions for the MCP engine and inertness tests (test/mcp-engine.test.js, test/mcp-inert.test.js): a fake
 * gateway that records every request it's given as JSON text, a host, an engine and a chat with fixed ids and times.
 * No vscode, no network, no clock. Not a test file: node --test loads it and finds none.
 */
const { Engine } = require("../src/engine.js");
const { systemPrompt } = require("../src/prompt.js");

/** What a request carried, in a fixed field order: what the gateway is given to send. @param {any} request */
function requestText(request) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of ["model", "assist", "session", "sessionBlock", "stream", "effort", "messages", "tools"]) {
    if (request[key] !== undefined) out[key] = request[key];
  }
  return JSON.stringify(out);
}

/** @param {any[]} script replies, in order */
function fakeClient(script) {
  /** @type {string[]} */
  const sent = [];
  return {
    sent,
    /** @param {any} request */
    async reply(request) {
      sent.push(requestText(request));
      const next = script.shift();
      if (!next) throw new Error("no more scripted replies");
      if (next.content) request.onText?.(next.content);
      return { content: "", calls: [], finishReason: "stop", usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        credits: null, ...next };
    },
  };
}

const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args) => ({ id, name, arguments: JSON.stringify(args) });

/** A chat with fixed ids and times, named by the user (so no title request goes out). @param {any} [extra] */
function chatOf(extra = {}) {
  return { id: "c1", title: "Scenario", titleSource: "user", created: 1, updated: 1, messages: [], compaction: null, usage: { tokens: 0 }, ...extra };
}

const SYSTEM = systemPrompt({ workspace: "C:\\work", os: "Windows", instructions: [{ path: "AGENTS.md", text: "Be brief." }], rules: "RULE" });

/** @param {{system?: string, extra?: any}} [options] */
function hostOf({ system = SYSTEM, extra = {} } = {}) {
  return {
    async systemPrompt() { return system; },
    needsApproval() { return null; },
    /** @param {string} name @param {any} args */
    async runTool(name, args) {
      if (name === "write_file") return { output: `Wrote ${args.path}`, summary: `Wrote ${args.path}`, change: { path: args.path, id: "k1" } };
      return { output: `${name} result for ${JSON.stringify(args)}`, summary: `${name} done` };
    },
    async save() {},
    ...extra,
  };
}

/** @param {any} client @param {any} host @param {any} settings */
function engineOf(client, host, settings) {
  return new Engine({ client, host, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 30, ...settings }), onEvent: () => {} });
}

module.exports = { requestText, fakeClient, hostOf, engineOf, chatOf, call, SYSTEM };
