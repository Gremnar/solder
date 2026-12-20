// @ts-check
"use strict";
const Module = /** @type {any} */ (require("node:module"));

/** Load synchronously with this test's editor API, restoring Node's loader even on failure.
 * @template T
 * @param {any} api @param {() => T} read @param {Record<string, any>} [stubs] */
function withVscode(api, read, stubs = {}) {
  const load = Module._load;
  Module._load = function (/** @type {string} */ name, /** @type {any[]} */ ...rest) {
    if (name === "vscode") return api;
    if (Object.hasOwn(stubs, name)) return stubs[name];
    return load.call(this, name, ...rest);
  };
  try { return read(); } finally { Module._load = load; }
}

/** @param {any} api */
function panelFixture(api) {
  const { SolderPanel } = withVscode(api, () => require("../src/panel.js"));
  return (/** @type {any} */ fields) => Object.assign(Object.create(SolderPanel.prototype), fields);
}

module.exports = { withVscode, panelFixture };
