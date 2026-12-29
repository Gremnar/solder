// @ts-check
"use strict";
/**
 * Solder's settings as they apply: VS Code's (user scope), with the organisation's policy over them (policy.js).
 * Everything reads settings through here, never vscode.workspace.getConfiguration("solder") directly.
 */
const vscode = require("vscode");
const { policy } = require("./policy.js");

function config() {
  return policy.wrap(vscode.workspace.getConfiguration("solder"));
}

/**
 * Whether Solder is in read-only mode: it looks, but the tools that change files are neither offered nor run. It's
 * how Solder starts (the setting's default); you turn changes on once (the guided setup, the panel's Enable tools,
 * or Settings), and nothing turns them off again but you, or your organization's ReadOnly policy (a number: 0 or 1).
 */
function readOnly() {
  if (policy.error) return true;
  const value = config().get("readOnly", true);
  return typeof value === "number" ? value !== 0 : value !== false;
}

/** Only an explicit user value or enforced policy can open the master switch.
 * Even a workspace override or a changed contribution default cannot opt in. */
function automaticMemory() {
  if (policy.error) return false;
  const settings = config();
  return policy.locked("automaticMemory") ? settings.get("automaticMemory", 0) === 1
    : settings.inspect("automaticMemory")?.globalValue === true;
}

/** Configured Brain folder (empty string means default `<globalStorage>/brain`). */
function brainFolder() {
  return String(config().get("brainFolder", "") || "").trim();
}

/** Whether automatic contextual recall runs per turn when Memory is enabled. */
function brainRecall() {
  const value = config().get("brainRecall", true);
  return typeof value === "number" ? value !== 0 : value !== false;
}

/** Whether automatic unbilled Assist maintenance runs when Memory is enabled and visible. */
function brainAutoReview() {
  const value = config().get("brainAutoReview", true);
  return typeof value === "number" ? value !== 0 : value !== false;
}

/** Whether opt-in meaning (vector) search for Brain pages is enabled. */
function brainEmbed() {
  const value = config().get("brainEmbed", false);
  return typeof value === "number" ? value !== 0 : value === true;
}

/** Whether Solder shows a VS Code notification when a reply finishes, fails, or needs approval while you're away. */
function notifyWhenAway() {
  const value = config().get("notifyWhenAway", true);
  return typeof value === "number" ? value !== 0 : value !== false;
}

/** Whether Solder proactively opens its Live Preview tab when writing or editing a renderable HTML or SVG file. */
function autoPreview() {
  const value = config().get("autoPreview", true);
  return typeof value === "number" ? value !== 0 : value !== false;
}

/** Turns changes on (read-only mode off), unless the organization sets it. @returns {Promise<boolean>} whether it could */
async function allowChanges() {
  if (policy.error || policy.locked("readOnly")) return false;
  await config().update("readOnly", false, vscode.ConfigurationTarget.Global);
  return true;
}

/** What's shown when changes can't be turned on because the organization's settings couldn't be read (policy.error). */
const READ_ONLY_UNREAD = "Your organization's settings for Solder couldn't be read, so Solder stays read-only until they can be. Ask your IT team.";

/** What's shown when your organization's model filter won't read: no model is offered, or sent to. */
const MODEL_FILTER_BROKEN = "Your organization's model filter isn't a valid pattern, so no model can be offered. Ask your IT team.";

/**
 * Which models a request may use: any, unless your organization enforces a model filter, when only those it matches
 * (none, if the filter won't read). null when there's no such rule.
 * @returns {((id: string) => boolean) | null}
 */
function modelAllowed() {
  if (!policy.locked("modelFilter")) return null;
  const filter = String(config().get("modelFilter", "") || "");
  if (!filter) return null;
  try { const pattern = new RegExp(filter, "i"); return (id) => pattern.test(id); } catch { return () => false; }
}

/** Docs may stay on Keywords for memory. An enforced keyword-only policy also rules out a model test.
 * @param {string} model */
function embeddingAllowed(model) {
  return !policy.error && (!policy.locked("docsSearch") || config().get("docsSearch", "") === "hybrid") &&
    (!model || modelAllowed()?.(model) !== false);
}

/** Whether a setting has an explicit value from policy or the user (vs falling back to package.json's default). @param {string} name */
function isConfigured(name) {
  if (policy.locked(name)) return true;
  const inspected = config().inspect(name);
  return !!(inspected && (inspected.globalValue !== undefined || inspected.workspaceValue !== undefined || inspected.workspaceFolderValue !== undefined));
}

module.exports = { config, policy, readOnly, automaticMemory, brainFolder, brainRecall, brainAutoReview, brainEmbed, notifyWhenAway, autoPreview, allowChanges, modelAllowed, embeddingAllowed, isConfigured, MODEL_FILTER_BROKEN, READ_ONLY_UNREAD };
