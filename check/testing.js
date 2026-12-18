// @ts-check
"use strict";
// Run via node check/run.js testing. A private profile, a fake model and fixed local tests.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { policy } = require("../src/policy.js");
const { SolderPanel } = require("../src/panel.js");
const own = require("node:module").createRequire(require.resolve("../src/panel.js"))("vscode");

exports.run = async function () {
  const dir = process.env.SOLDER_CHECK_DIR;
  if (!dir) throw new Error("Run with check/run.js");
  const log = (/** @type {string} */ line) => fs.appendFileSync(path.join(dir, "testing.log"), line + "\n");
  const subscriptions = /** @type {vscode.Disposable[]} */ ([]);
  let panel;
  const warning = own.window.showWarningMessage;
  try {
    own.window.showWarningMessage = async () => "Undo all";
    const root = path.join(dir, "ws");
    assert.equal(vscode.workspace.workspaceFolders?.[0].uri.fsPath.toLowerCase(), root.toLowerCase());
    const config = vscode.workspace.getConfiguration("solder");
    const program = config.inspect("nodeTestRunner")?.globalValue;
    assert.ok(typeof program === "string" && program);
    assert.equal(config.get("scratchFolder"), path.join(dir, "test-scratch"));
    if (!/^node(?:\.exe)?$/.test(path.basename(program))) {
      log("NOTE Use a standalone Node.js 24 or newer to check actual test runs.");
      return;
    }
    policy.apply(new Map([["readonly", 0]]), "");
    panel = /** @type {any} */ (new SolderPanel(/** @type {any} */ ({
      secrets: { get: async () => "" }, subscriptions, extension: vscode.extensions.getExtension("gremnar.solder"),
      globalStorageUri: vscode.Uri.file(path.join(dir, "gs-tests")),
    })));
    panel.refreshModels = async () => {};
    panel.chat.model = "model-a";
    panel.chat.titleSource = "user";
    panel.chat.title = "Tests";
    const id = panel.chat.id;
    const posted = /** @type {any[]} */ ([]);
    panel.view = { webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); } }, visible: true };
    const state = () => posted.filter(m => m.type === "state").at(-1);
    const file = "addition.test.cjs";
    const scratch = panel.tools.scratchPath(id);
    assert.equal(path.relative(path.join(dir, "test-scratch", id), scratch), "");
    assert.ok(!fs.existsSync(path.join(scratch, file)));
    const source = 'require("node:test")("addition", () => require("node:assert/strict").equal(require("./addition.cjs")(2, 3), 5));\n';
    fs.writeFileSync(path.join(root, file), source, { flag: "wx" });
    fs.writeFileSync(path.join(root, "addition.cjs"), "module.exports = (a,b) => a-b;\n", { flag: "wx" });
    const scratchTest = 'require("node:test")("scratch", () => require("node:assert/strict").equal(1+2,3));\n';
    // Project commands need no setting, so this profile offers run beside run_tests until AllowRun=0 leaves Node alone.
    let useScratch = false, offered = false, commands = false, commandsOffered = true, sends = 0, fixSource = false;
    const client = { reply: async (/** @type {any} */ req) => {
      req.beforeSend?.();
      if (req.messages.at(-1).role === "tool") {
        const call = req.messages.at(-2).tool_calls?.[0]?.function.name;
        if (call !== "edit_file" && call !== "write_file") return { content: "Done", calls: [], finishReason: "stop" };
      } else if (fixSource) {
        fixSource = false;
        return { content: "", finishReason: "tool_calls", calls: [{ name: "edit_file", id: "fix-addition",
          arguments: JSON.stringify({ path: "addition.cjs", old_text: "a-b", new_text: "a+b" }) }] };
      } else if (useScratch && !fs.existsSync(path.join(scratch, file))) {
        return { content: "", finishReason: "tool_calls", calls: [{ name: "write_file", id: "create-test",
          arguments: JSON.stringify({ path: path.join(scratch, file), content: scratchTest }) }] };
      }
      offered = req.tools.some((/** @type {any} */ t) => t.function.name === "run_tests");
      commands = req.tools.some((/** @type {any} */ t) => t.function.name === "run");
      return { content: "", finishReason: "tool_calls", calls: [{ name: "run_tests", id: "again",
        arguments: JSON.stringify({ files: [file], scratch: useScratch }) }] };
    } };
    panel._client = client;
    panel.client = () => client;
    const seen = new Set();
    /** @param {string} action */
    const turn = async (action) => {
      offered = commands = false;
      panel.post();
      const from = panel.chat.messages.length;
      await panel.receiveMessage(panel.view, { type: "send", text: "Check addition", draftId: "check" + ++sends,
        chatId: id, composer: state().composer });
      let cards = 0;
      for (let i = 0; i < 600 && panel.runs.get(id); i++) {
        const card = state().approvals[0];
        if (card && !seen.has(card.id)) {
          cards++;
          assert.ok(action === "decline" || action === "once" || action === "remember", "unexpected approval");
          const display = process.platform === "win32" ? program.replace(/['\u2018-\u201b]/g, c => c + c) : program.replaceAll("'", "'\\''");
          assert.ok(card.command.includes("'" + display + "' --permission ") && card.command.endsWith(" -- ./" + file));
          assert.equal(path.relative(useScratch ? scratch : root, card.cwd), "");
          assert.ok(card.reason.includes("Undo") && card.reason.includes("output"));
          assert.equal(card.chatId, id);
          seen.add(card.id);
          await panel.receiveMessage(panel.view, { type: "decide", id: card.id, chatId: id,
            decision: action === "decline" ? "decline" : "allow", remember: action === "remember" });
        }
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(panel.runs.has(id), false, "still busy");
      const receipt = panel.chat.messages.slice(from).find((/** @type {any} */ m) => m.role === "tool" && m.meta?.name === "run_tests");
      assert.ok(receipt, "missing test receipt");
      assert.equal(offered, action !== "disabled");
      assert.equal(commands, commandsOffered && action !== "disabled", "run offered");
      assert.equal(cards, ["repeat", "disabled"].includes(action) ? 0 : 1);
      return receipt;
    };
    const failed = await turn("remember");
    assert.equal(failed.meta.failed, true);
    assert.match(failed.content, /1 failed/);
    assert.match(failed.content, /addition/);
    assert.equal(state().testGrants, 1);
    log("PASS a real failing test returns the failure and remembers the exact command");
    const passStart = panel.chat.messages.length;
    fixSource = true;
    const passed = await turn("repeat");
    assert.ok(!passed.meta.failed);
    assert.match(passed.content, /1 passed, 0 failed/);
    assert.doesNotMatch(passed.content, /TAP version/);
    log("PASS correcting the implementation and repeating returns counts only");
    useScratch = true;
    const other = await turn("once");
    assert.match(other.content, /1 passed/);
    assert.equal(fs.readFileSync(path.join(scratch, file), "utf8"), scratchTest);
    log("PASS a scripted write creates the scratch test before the separate run approval");
    for (const [step, folder, repeat] of [[failed, root, false], [passed, root, true], [other, scratch, false]]) {
      const detail = step.meta.invocation;
      assert.equal(path.relative(folder, detail.cwd), "");
      assert.equal(detail.repeat, repeat);
      panel.sendStepOutput(step.meta.testStep);
      const text = posted.findLast(m => m.type === "stepOutput" && m.id === step.meta.testStep).output;
      assert.ok(text.includes(detail.cwd) && text.includes(detail.command) && text.includes(step.content));
    }
    log("PASS each result opens its own local command and folder even with reused call IDs");
    assert.match((await turn("decline")).content, /declined/i);
    log("PASS a same-named scratch test asks separately and Run once grants no repeat");
    useScratch = false;
    fs.appendFileSync(path.join(root, file), "// revised\n");
    assert.match((await turn("remember")).content, /1 passed/);
    assert.equal(state().testGrants, 1);
    await panel.receiveMessage(panel.view, { type: "forgetTests", chatId: id });
    assert.equal(state().testGrants, 0);
    assert.match((await turn("decline")).content, /declined/i);
    log("PASS a saved test change and forgetting consent each restore the prompt");
    await panel.undoTask(passStart);
    assert.match(fs.readFileSync(path.join(root, "addition.cjs"), "utf8"), /a-b/);
    log("PASS Undo restores the implementation after a passing rerun");
    policy.apply(new Map([["readonly", 0], ["allowrun", 0]]), "");
    commandsOffered = false;
    assert.match((await turn("once")).content, /1 failed/);
    log("PASS AllowRun=0 removes project commands and keeps the approved Node.js runner");
    policy.apply(new Map([["readonly", 0], ["allowtestruns", 0]]), "");
    assert.match((await turn("disabled")).content, /did not run/i);
    log("PASS organization policy removes the command and blocks an unoffered call");
  } catch (error) { log("!!! " + String(error instanceof Error ? error.stack : error)); }
  finally {
    own.window.showWarningMessage = warning;
    panel?.runs.stopAll();
    for (const sub of subscriptions) sub.dispose();
    policy.apply(new Map(), "");
    log("=== end");
  }
};
