// @ts-check
"use strict";
// Compact scripted choices in the SQLite and editor fixtures. Pick the
// version from the actual outbound rows, without access to the store.
/** @param {any[]} messages @param {string} choice */
function commitLine(messages, choice) {
  const [kind, topic, text, file] = choice.split("|");
  const scope = kind.endsWith("Personal") ? "personal" : "project";
  const rows = messages.flatMap(m => String(m.content).split("\n").filter(line => line.startsWith('[{"topic":')).flatMap(line => JSON.parse(line)));
  const old = rows.find(r => r.scope === scope && (r.topic === topic || (file && r.path === file && r.text === text)));
  const retire = kind.startsWith("Remove");
  const args = { tool: "memory_commit", scope, action: retire ? "retire" : old ? "replace" : "create",
    ...(old ? { ref: old.ref } : { topic }), ...(retire && text ? { path: old?.path, evidence: text } : retire ? {} : { text, path: file }) };
  return "\nSOLDER_MEMORY|" + JSON.stringify(args);
}
module.exports = { commitLine };
