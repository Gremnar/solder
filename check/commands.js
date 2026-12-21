// @ts-check
"use strict";
// Real extension host, throwaway settings and fixed local programs. No model or project code.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { policy } = require("../src/policy.js");
const { SolderPanel } = require("../src/panel.js");
const own = require("node:module").createRequire(require.resolve("../src/panel.js"))("vscode");

exports.run = async function () {
  const dir = process.env.SOLDER_CHECK_DIR, program = process.env.SOLDER_CHECK_NODE;
  if (!dir || !program) throw new Error("Run with check/run.js");
  const log = (/** @type {string} */ text) => fs.appendFileSync(path.join(dir, "commands.log"), text + "\n");
  const subscriptions = /** @type {vscode.Disposable[]} */ ([]);
  const warning = own.window.showWarningMessage;
  /** @type {any} */
  let panel;
  try {
    if (!/^node(?:\.exe)?$/i.test(path.basename(program))) {
      log("NOTE Start the command check with standalone Node.js.");
      return;
    }
    const root = path.join(dir, "ws");
    assert.equal(path.relative(root, vscode.workspace.workspaceFolders?.[0].uri.fsPath || ""), "");
    const config = vscode.workspace.getConfiguration("solder");
    // Commands need no setting. The retired solder.enableRun, left off in this profile's user settings (and below in
    // the workspace's), neither enables nor blocks them, and Solder never edits either file.
    const userSettings = path.join(dir, "commands", "ud", "User", "settings.json"), userText = fs.readFileSync(userSettings, "utf8");
    assert.equal(config.inspect("enableRun")?.globalValue, false);
    assert.equal(vscode.extensions.getExtension("gremnar.solder")?.packageJSON.contributes.configuration.properties["solder.enableRun"], undefined);
    assert.ok(!config.get("nodeTestRunner"));
    const workspaceSettings = path.join(root, ".vscode", "settings.json");
    assert.ok(!fs.existsSync(workspaceSettings));
    let leftoverEvents = 0;
    subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration("solder.enableRun")) leftoverEvents++; }));
    const first = path.join(root, "first job"), second = path.join(root, "second");
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const entry = path.join(first, "verify.cjs");
    const source = path.join(first, "price.cjs");
    fs.writeFileSync(source, "module.exports = (a,b) => a-b;\n");
    fs.writeFileSync(entry, 'const v = require("./price.cjs")(7, 3); console.log("total=" + v); process.exitCode = v === 10 ? 0 : 1;\n');
    fs.writeFileSync(path.join(first, "wait.cjs"), 'require("node:fs").writeFileSync("started", "ready"); setTimeout(() => {}, 30000);\n');
    fs.writeFileSync(path.join(second, "verify.cjs"), 'console.log("other=" + (10 + 11));\n');

    own.window.showWarningMessage = async () => "Undo all";
    policy.apply(new Map([["readonly", 0]]), "");
    panel = /** @type {any} */ (new SolderPanel(/** @type {any} */ ({
      secrets: { get: async () => "" }, subscriptions, extension: vscode.extensions.getExtension("gremnar.solder"),
      globalStorageUri: vscode.Uri.file(path.join(dir, "gs-commands")),
    })));
    panel.refreshModels = async () => {};
    const posted = /** @type {any[]} */ ([]);
    panel.view = { webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); } }, visible: true };
    const state = () => posted.findLast(m => m.type === "state");
    const send = (/** @type {any} */ packet) => panel.receiveMessage(panel.view, packet);
    let file = "verify.cjs", cwd = "first job", edit = false, enabled = true, sends = 0;
    const client = { reply: async (/** @type {any} */ req) => {
      req.beforeSend?.();
      const last = req.messages.at(-1);
      if (last.role === "tool" && req.messages.at(-2).tool_calls?.[0]?.function.name !== "edit_file")
        return { content: "Done", calls: [], finishReason: "stop" };
      const names = req.tools.map((/** @type {any} */ t) => t.function.name);
      assert.equal(names.includes("run"), enabled);
      assert.ok(!names.includes("run_tests"));
      const fix = edit && last.role !== "tool";
      const cmd = process.platform === "win32" ? `& '${program}' ${file}` : `"${program}" ${file}`;
      const args = fix ? { path: "first job/price.cjs", old_text: "a-b", new_text: "a+b" } : { command: cmd, cwd };
      return { content: "", finishReason: "tool_calls", calls: [{
        name: fix ? "edit_file" : "run", id: "same", arguments: JSON.stringify(args),
      }] };
    } };
    panel._client = client;
    panel.client = () => client;
    /** @param {() => any} condition @param {string} why */
    const wait = async (condition, why) => {
      for (let i = 0; i < 600; i++) {
        if (condition()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error(why);
    };
    const begin = async () => {
      const chat = panel.chat, start = chat.messages.length;
      chat.model = "model-a";
      chat.titleSource = "user";
      chat.title = "Price " + sends;
      panel.post();
      await send({ type: "send", chatId: chat.id, text: "Check price", composer: state().composer, draftId: "cmd" + ++sends });
      return { id: chat.id, start };
    };
    const approval = async () => {
      await wait(() => state().approvals.length, "missing command approval");
      const card = state().approvals[0];
      assert.equal(card.chatId, panel.chat.id);
      assert.equal(path.relative(card.cwd, path.join(root, cwd)), "");
      assert.ok(card.command.includes(file) && card.command.includes(path.basename(program)));
      assert.match(card.reason, /Undo/);
      return card;
    };
    /** @param {any} card */
    const allow = (card, remember = false) => send({ type: "decide", chatId: card.chatId, id: card.id, decision: "allow", remember });
    /** @param {{id: string, start: number}} task */
    const finish = async ({ id, start }) => {
      await wait(() => !panel.runs.has(id), "run still active");
      const receipt = panel.chatById(id)?.messages.slice(start).find((/** @type {any} */ m) => m.role === "tool" && m.meta?.name === "run");
      assert.ok(receipt, "missing run receipt");
      return receipt;
    };
    /** The retired setting in the workspace's own settings file, once VS Code has told every listener. @param {boolean} value */
    const leftover = async (value) => {
      const before = leftoverEvents;
      fs.mkdirSync(path.dirname(workspaceSettings), { recursive: true });
      fs.writeFileSync(workspaceSettings, JSON.stringify({ "solder.enableRun": value }));
      await wait(() => leftoverEvents > before && vscode.workspace.getConfiguration("solder").inspect("enableRun")?.workspaceValue === value,
        "VS Code did not report the workspace setting");
      return fs.readFileSync(workspaceSettings, "utf8");
    };
    let workspaceText = await leftover(false);
    assert.ok(panel.commandsEnabled(panel.toolsFor(panel.chat)), "available with the retired setting off in user and workspace settings");
    const a = await begin(), card = await approval();
    assert.equal(card.repeatable, true);
    await allow(card, true);
    const failure = await finish(a);
    assert.ok(failure.meta.failed);
    assert.match(failure.content, /total=4/);
    assert.equal(state().runGrants, 1);
    // Changing the retired setting resets nothing: the remembered repeat below still applies.
    workspaceText = await leftover(true);
    workspaceText = await leftover(false);
    assert.equal(panel.runPermissions.count(a.id), 1);
    edit = true;
    const fix = await begin();
    const pass = await finish(fix);
    edit = false;
    assert.match(pass.content, /total=10/);
    assert.ok(!pass.meta.failed && pass.meta.invocation.repeat);
    assert.ok(fs.readFileSync(source, "utf8").includes("a+b"));
    assert.notEqual(pass.meta.testStep, failure.meta.testStep);
    for (const result of [failure, pass]) {
      panel.sendStepOutput(result.meta.testStep);
      const detail = posted.findLast(m => m.type === "stepOutput" && m.id === result.meta.testStep).output;
      const { cwd: recorded, command } = result.meta.invocation;
      assert.equal(path.relative(recorded, first), "");
      assert.ok(detail.includes(recorded), "the displayed folder matches the one used");
      assert.ok(detail.includes(command), "the displayed command matches the one approved");
      assert.ok(detail.includes(result.content), "the step has its own output");
    }
    log("PASS command approval, saved native fix, exact repeat and separate history for reused call IDs");
    log("PASS commands need no setting, and the retired one, off or changed in user and workspace settings, resets nothing");
    // Declining a command passes the optional reason to the model and does not block subsequent commands.
    file = "again.cjs";
    fs.copyFileSync(entry, path.join(first, file));
    const declinedWithReason = await begin(), declineCard = await approval();
    await send({ type: "decide", chatId: declineCard.chatId, id: declineCard.id, decision: "decline", note: "run verify.cjs instead" });
    const declineReceipt = await finish(declinedWithReason);
    assert.ok(declineReceipt.meta.failed);
    assert.match(declineReceipt.content, /Reason: run verify\.cjs instead/);
    log("PASS declining a command returns the optional reason without blocking later commands");
    const queued = await begin(), next = await approval();
    await panel.pathLock.withPaths([first], async () => {
      await allow(next, true);
      await wait(() => panel.runs.get(a.id)?.status.includes("Waiting for the command folder"), "missing folder wait");
      assert.ok(!panel.runningCommands.has(a.id));
      await send({ type: "forgetRuns", chatId: a.id });
      assert.equal(state().runGrants, 0);
      await send({ type: "new" });
      assert.notEqual(panel.chat.id, a.id);
    });
    const completed = await finish(queued);
    assert.match(completed.content, /total=10/);
    assert.ok(!completed.meta.invocation.repeat);
    assert.doesNotMatch(JSON.stringify(panel.chat.messages), /total=10/);
    await send({ type: "open", id: a.id });
    assert.equal(state().runGrants, 0);
    log("PASS an approved command waiting for its folder finishes in the original chat after switching");
    log("PASS Forget during a folder wait also revokes a pending repeat grant");
    const delayed = await begin(), waiting = await approval();
    await panel.pathLock.withPaths([first], async () => {
      await allow(waiting, true);
      await wait(() => panel.runs.get(a.id)?.status.includes("Waiting for the command folder"), "missing second wait");
      await send({ type: "send", chatId: a.id, text: "Skip that run", composer: state().composer, draftId: "cmd" + ++sends });
      const skipped = await finish(delayed);
      assert.match(skipped.content, /did not run because the user sent a new message/);
      assert.ok(skipped.meta.failed && !skipped.content.includes("total="));
    });
    assert.equal(state().runGrants, 0);
    log("PASS steering releases the waiting task before the folder is free");
    const redirected = await begin(), old = await approval();
    await send({ type: "send", chatId: a.id, text: "Hold the check", composer: state().composer, draftId: "cmd" + ++sends });
    await wait(() => !state().approvals.length, "previous card remained after a message");
    await allow(old);
    const withdrawn = await finish(redirected);
    assert.ok(withdrawn.meta.failed && !withdrawn.content.includes("total="));
    assert.match(withdrawn.content, /did not run because the user sent a new message/);
    assert.equal(state().runGrants, 0);
    log("PASS a new instruction withdraws the command without waiting for an answer");
    file = "wait.cjs";
    const slow = await begin(), pending = await approval();
    await send({ type: "new" });
    const other = panel.chat.id;
    assert.notEqual(a.id, other);
    await allow(pending);
    assert.ok(!fs.existsSync(path.join(first, "started")));
    await send({ type: "open", id: a.id });
    assert.equal((await approval()).id, pending.id);
    await allow(pending);
    await wait(() => fs.existsSync(path.join(first, "started")), "first command did not start");
    await send({ type: "new" });
    file = "verify.cjs";
    cwd = "second";
    const b = await begin();
    await allow(await approval());
    const result = await finish(b);
    assert.match(result.content, /other=21/);
    assert.ok(panel.runs.has(a.id), "a separate chat should still be running");
    await send({ type: "stop", chatId: a.id });
    await wait(() => !panel.runs.has(a.id), "Stop did not reach the first chat");
    assert.equal(panel.chat.id, b.id);
    assert.doesNotMatch(JSON.stringify(panel.chat.messages), /total=|wait\.cjs/);
    log("PASS pending consent follows the selected chat and a disjoint command completes before targeted Stop");
    await send({ type: "open", id: a.id });
    assert.doesNotMatch(JSON.stringify(panel.chat.messages), /other=21/);
    await panel.undoTask(fix.start);
    assert.ok(fs.readFileSync(source, "utf8").includes("a-b"));
    assert.ok(fs.existsSync(path.join(first, "started")));
    log("PASS Undo restores the native edit and leaves external effects alone");
    cwd = "first job";
    const declined = await begin(), last = await approval();
    await send({ type: "decide", chatId: a.id, id: last.id, decision: "decline" });
    assert.match((await finish(declined)).content, /declin/i);
    enabled = false;
    for (const [key, value] of /** @type {[string, any][]} */ ([["allowrun", 0], ["allowtestruns", 0], ["allowrun", "broken"],
      ["allowtestruns", "broken"], ["allowrun", 2], ["readonly", 1]])) {
      policy.apply(new Map([["readonly", 0], [key, value]]), "");
      const refusal = await finish(await begin());
      assert.ok(refusal.meta.failed && !refusal.content.includes("total="), key + "=" + value);
      assert.ok(!state().approvals.length, key + "=" + value);
    }
    policy.apply(new Map([["readonly", 0]]), "The policy could not be read in this check.");
    assert.ok(!panel.commandsEnabled(panel.toolsFor(panel.chat)), "an unreadable policy");
    log("PASS declining and each blocking, malformed or unreadable execution policy block the program");
    // Unset or enabled policy offers the tool and still asks for each new command.
    enabled = true;
    for (const given of /** @type {[string, any][][]} */ ([[], [["allowrun", 1]], [["allowrun", 1], ["allowtestruns", 1]]])) {
      policy.apply(new Map([["readonly", 0], ...given]), "");
      const asked = await begin(), shown = await approval();
      await send({ type: "decide", chatId: shown.chatId, id: shown.id, decision: "decline" });
      const outcome = await finish(asked);
      assert.ok(outcome.meta.failed && /declin/i.test(outcome.content) && !outcome.content.includes("total="), JSON.stringify(given));
    }
    assert.equal(fs.readFileSync(userSettings, "utf8"), userText, "user settings untouched");
    assert.equal(fs.readFileSync(workspaceSettings, "utf8"), workspaceText, "workspace settings untouched");
    log("PASS unset and enabled policies still ask, and the retired setting's files are never edited");
  } catch (error) { log("!!! " + String(error instanceof Error ? error.stack : error)); }
  finally {
    own.window.showWarningMessage = warning;
    panel?.runs.stopAll();
    for (const sub of subscriptions) sub.dispose();
    policy.apply(new Map(), "");
    // The workspace is shared with the other checks.
    try { fs.rmSync(path.join(dir, "ws", ".vscode"), { recursive: true, force: true }); } catch { /* best effort */ }
    log("=== end");
  }
};
