// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js policy` (see check/README.md).
// Runs inside a real VS Code extension host: Solder activates with its policy read (real reg.exe), and a policy in
// force is what settings see, with locked settings left as they were.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
// The repo this file is in, and the throwaway folder check/run.js made for this run.
const REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "policy.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, detail);

exports.run = async function () {
  fs.writeFileSync(LOG, `=== policy ${new Date().toISOString()}\n`);
  try { await main(); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  const began = Date.now();
  await ext.activate();
  check("activates (with the policy read first)", ext.isActive, `${Date.now() - began} ms`);
  const { policy } = require(path.join(REPO, "src", "policy.js"));
  const { config, isConfigured } = require(path.join(REPO, "src", "config.js"));
  const { SolderPanel } = require(path.join(REPO, "src", "panel.js"));
  check("no policy on this PC, and no error", policy.error === "" && policy.names.length === 0, JSON.stringify({ error: policy.error, names: policy.names }));
  const user = vscode.workspace.getConfiguration("solder");
  await user.update("maxRounds", 40, vscode.ConfigurationTarget.Global);
  // A policy in force (as if read from the registry).
  policy.apply(new Map([["endpoint", "https://gw.example.com/v1/chat/completions"], ["maxrounds", 12], ["orgrules", "Comment in English."]]), "");
  check("enforced values are what Solder reads", config().get("endpoint", "") === "https://gw.example.com/v1/chat/completions" && config().get("maxRounds", 30) === 12);
  await config().update("maxRounds", 77, vscode.ConfigurationTarget.Global);
  check("a locked setting isn't written", vscode.workspace.getConfiguration("solder").get("maxRounds") === 40, String(vscode.workspace.getConfiguration("solder").get("maxRounds")));
  check("the user's own value is still there underneath", config().own("maxRounds", 30) === 40);
  await config().update("effort", "high", vscode.ConfigurationTarget.Global);
  check("an unlocked one is", vscode.workspace.getConfiguration("solder").get("effort") === "high");

  // PromptCaching policy + dynamic compactAt default (225k active vs 100k off, overridden by explicit CompactAtTokens / user value).
  const gs = path.join(T, "gs-policy");
  fs.rmSync(gs, { recursive: true, force: true });
  const panel = new SolderPanel({ secrets: { get: async () => "", store: async () => {}, delete: async () => {} }, subscriptions: [], extension: ext,
    globalStorageUri: vscode.Uri.file(gs), storageUri: undefined, extensionUri: ext.extensionUri }, { appendLine() {}, show() {} });
  const origRefresh = policy.refresh;
  policy.refresh = async () => false;
  try {
    await user.update("promptCaching", undefined, vscode.ConfigurationTarget.Global);
    await user.update("compactAtTokens", undefined, vscode.ConfigurationTarget.Global);
    policy.apply(new Map([["promptcaching", "on"]]), "");
    const onSettings = panel.settings();
    check("PromptCaching=on locks promptCaching and defaults compactAt to 225,000 when unset",
      policy.locked("promptCaching") && onSettings.promptCaching === "on" && onSettings.cacheDiscount === "on" && onSettings.compactAt === 225_000 && !isConfigured("compactAtTokens"),
      JSON.stringify({ locked: policy.locked("promptCaching"), promptCaching: onSettings.promptCaching, cacheDiscount: onSettings.cacheDiscount, compactAt: onSettings.compactAt }));
    await panel.settingsScreen.open();
    await panel.settingsScreen.handle({ action: "set", field: "promptCaching", value: "off" });
    check("locked PromptCaching refuses Settings changes", config().get("promptCaching", "auto") === "on");

    policy.apply(new Map([["promptcaching", "on"], ["compactattokens", 175_000]]), "");
    const forcedCompact = panel.settings();
    check("explicit CompactAtTokens policy overrides the 225,000 automatic default",
      isConfigured("compactAtTokens") && forcedCompact.compactAt === 175_000, String(forcedCompact.compactAt));

    panel.cacheDiscount.state = { value: "on", asOf: "2026-12-04T00:00:00.000Z", how: "test" };
    policy.apply(new Map([["promptcaching", "off"]]), "");
    const offSettings = panel.settings();
    check("PromptCaching=off overrides live detected cache discount and defaults compactAt to 100,000",
      offSettings.cacheDiscount === "off" && offSettings.compactAt === 100_000, JSON.stringify({ cacheDiscount: offSettings.cacheDiscount, compactAt: offSettings.compactAt }));

    policy.apply(new Map(), "");
    await panel.settingsScreen.open();
    await panel.settingsScreen.handle({ action: "set", field: "promptCaching", value: "on" });
    await panel.settingsScreen.handle({ action: "set", field: "compactAt", value: "160000" });
    const custom = panel.settings();
    const valsBefore = await panel.settingsScreen.values();
    check("user custom compactAt overrides 225k and Settings exposes Reset to auto",
      custom.compactAt === 160_000 && valsBefore.compactAtCustom === true && valsBefore.compactAtDefault === 225_000 && valsBefore.cacheActive === true,
      JSON.stringify({ compactAt: custom.compactAt, custom: valsBefore.compactAtCustom, def: valsBefore.compactAtDefault, active: valsBefore.cacheActive }));
    await panel.settingsScreen.handle({ action: "resetCompactAt" });
    const resetSettings = panel.settings();
    const valsAfter = await panel.settingsScreen.values();
    check("resetCompactAt clears custom override back to automatic 225,000",
      !isConfigured("compactAtTokens") && resetSettings.compactAt === 225_000 && valsAfter.compactAtCustom === false,
      JSON.stringify({ compactAt: resetSettings.compactAt, custom: valsAfter.compactAtCustom }));
    panel.settingsScreen.close();
  } finally {
    policy.refresh = origRefresh;
    await user.update("promptCaching", undefined, vscode.ConfigurationTarget.Global);
    await user.update("compactAtTokens", undefined, vscode.ConfigurationTarget.Global);
    await user.update("maxRounds", undefined, vscode.ConfigurationTarget.Global);
    await user.update("effort", undefined, vscode.ConfigurationTarget.Global);
    policy.apply(new Map(), "");
    fs.rmSync(gs, { recursive: true, force: true });
  }
}
