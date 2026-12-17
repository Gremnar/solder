// @ts-check
"use strict";
// Run inside a temporary VS Code profile via node check/run.js coordination.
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
  const log = (/** @type {string} */ line) => fs.appendFileSync(path.join(dir, "coordination.log"), line + "\n");
  const warning = own.window.showWarningMessage;
  const info = own.window.showInformationMessage;
  try {
    const root = path.join(dir, "ws");
    assert.equal(vscode.workspace.workspaceFolders?.[0].uri.fsPath.toLowerCase(), root.toLowerCase());
    const names = ["producer.txt", "source.txt", "consumer.txt", "example.txt"];
    const start = path.join(root, "start"), next = path.join(root, "next");
    for (const folder of [start, next]) fs.mkdirSync(folder);
    for (const file of names) fs.writeFileSync(path.join(start, file), "original", { flag: "wx" });
    own.window.showWarningMessage = async () => "Undo all";
    own.window.showInformationMessage = async () => undefined;
    policy.apply(new Map([["readonly", 1]]), "");
    const panel = /** @type {any} */ (new SolderPanel(/** @type {any} */ ({
      secrets: { get: async () => "" }, subscriptions: [], extension: vscode.extensions.getExtension("gremnar.solder"),
      globalStorageUri: vscode.Uri.file(path.join(dir, "gs-coordination")),
    })));
    panel.refreshModels = async () => {};
    panel.chat.model = "model-a";
    panel.chat.titleSource = "user";
    panel.chat.folder = "start";
    const posted = [];
    panel.view = { webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); } }, visible: true };
    const command = { type: "command", name: "coordinate", arg: "--review Align examples" };
    let reviews = 0;
    let isolated = false;
    const client1 = { reply: async (/** @type {any} */ req) => {
      req.beforeSend?.();
      const last = req.messages.at(-1);
      if (!req.tools) {
        reviews++;
        assert.ok(names.every(name => last.content.includes("saved " + name)));
        assert.match(last.content, /original/);
        assert.match(last.content, /selected text/);
        assert.doesNotMatch(JSON.stringify(req.messages), /unrelated undo|private draft|image_url|data:image/);
        isolated = true;
        return { content: "FINDINGS Check both formats", calls: [], finishReason: "stop" };
      }
      if (last.role === "tool") return { content: "Done", calls: [], finishReason: "stop" };
      const worker = /Carry out only assignment (\d)/.exec(last.content);
      if (!worker) await panel.setFolder(next);
      const i = worker ? (Number(worker[1]) - 1) * 2 : 0;
      return { content: "Contract: Both examples use the saved prefix. Check: Compare both examples.", finishReason: "tool_calls",
        calls: worker ? names.slice(i, i + 2).map((file, j) => ({ id: file, name: j ? "write_file" : "edit_file",
          arguments: JSON.stringify(j ? { path: file, content: "saved " + file }
            : { path: file, old_text: "original", new_text: "saved " + file }) }))
          : ["producer", "consumer"].map((role, n) => ({ id: role, name: "delegate",
            arguments: JSON.stringify({ role, task: "Update " + role, mode: "edit", paths: names.slice(n * 2, n * 2 + 2) }) })) };
    } };
    panel.client = () => client1;
    await panel.onMessage(command);
    assert.equal(panel.chat.messages.length, 0);
    assert.ok(posted.some(m => m.type === "restore" && m.text === "/coordinate " + command.arg));
    log("PASS read-only command restores the draft");
    policy.apply(new Map([["readonly", 0]]), "");
    const nested = { ...command, arg: "--review /direct Align examples" };
    await panel.onMessage(nested);
    assert.equal(panel.chat.messages.length + panel.runs.size, 0);
    assert.ok(posted.some(m => m.type === "restore" && m.text === "/coordinate " + nested.arg));
    log("PASS conflicting task commands restore the draft before dispatch");
    panel.attachments = [{ kind: "paste", text: "a".repeat(9800), lines: 1 }];
    await panel.onMessage(command);
    assert.equal(panel.chat.messages.length, 0);
    assert.equal(panel.attachments.length, 1);
    assert.equal(panel.runs.size, 0);
    log("PASS oversized context retains attachments and costs no request");
    panel.post();
    const displayed = posted.filter(m => m.type === "state").at(-1);
    panel.attachments = [{ id: "added", kind: "paste", text: "queued elsewhere", lines: 1 }];
    await panel.receiveMessage(panel.view, { ...command, draftId: "old", chatId: panel.chat.id, composer: displayed.composer });
    assert.ok(posted.some(m => m.type === "draftResult" && m.draftId === "old" && !m.accepted));
    assert.equal(panel.chat.messages.length + panel.runs.size, 0);
    assert.equal(panel.attachments[0].id, "added");
    log("PASS stale command refuses a newly added chip and refreshes the draft");
    panel.chat.notes = ["unrelated undo"];
    panel.knowledge.pending.set(panel.chat.id, { chip: { id: "private draft", knowledge: true, label: "Finding" } });
    panel.attachments = [{ kind: "paste", text: "selected text", lines: 1, visual: true, id: "selected" }];
    const request = { ...command, draftId: "coord", chatId: panel.chat.id, visualIds: ["selected"] };
    await panel.onMessage(request);
    await panel.onMessage(request);
    for (let i = 0; i < 600 && panel.runs.get(panel.chat.id); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(reviews, 1);
    assert.ok(isolated);
    assert.equal(panel.knowledge.pending.get(panel.chat.id).chip.id, "private draft");
    assert.equal(panel.chat.messages.filter((/** @type {any} */ m) => m.role === "user").length, 1);
    assert.ok(posted.some(m => m.type === "draftResult" && m.accepted));
    log("PASS duplicate submission starts one turn and only the selected text reaches review");
    assert.equal(panel.chat.folder, "next");
    assert.deepEqual(fs.readdirSync(next), []);
    assert.ok(names.every(file => fs.readFileSync(path.join(start, file), "utf8").includes("saved " + file)));
    log("PASS switching the working folder during the parent reply leaves all four writes in the original folder");
    assert.ok(posted.some(m => m.type === "stepOutput" && m.output.includes("FINDINGS Check both formats")));
    log("PASS one tool-free check saw actual edit and write results and refreshed the report");
    const entries = panel.chat.messages.flatMap((/** @type {any} */ m) => panel.messageChanges(m));
    assert.equal(entries.length, 4);
    assert.ok(entries.every((/** @type {any} */ e) => path.basename(path.dirname(e.change.backup)) === panel.chat.id));
    await panel.undoTask(0);
    assert.ok(names.every(file => fs.readFileSync(path.join(start, file), "utf8") === "original"));
    log("PASS parent Undo all restored all four originals");

    const offered = [];
    const workerCalls = names.slice(0, 2).map((role, index) => ({ id: "scout" + index, name: "delegate",
      arguments: JSON.stringify({ role, task: "Trace " + role }) }));
    const directClient = { reply: async (/** @type {any} */ req) => {
      req.beforeSend?.();
      offered.push([req.tools.some((/** @type {any} */ tool) => tool.function.name === "delegate"),
        req.messages[0].content.includes("parallel delegate")]);
      return req.messages.at(-1).role === "tool"
        ? { content: "Finished", calls: [], finishReason: "stop" }
        : { content: "", calls: offered.length === 1 ? workerCalls : workerCalls.slice(0, 1), finishReason: "tool_calls" };
    } };
    panel.client = () => directClient;
    for (const name of ["direct", ""]) {
      panel.post();
      const state = posted.filter(m => m.type === "state").at(-1);
      const packet = { type: name ? "command" : "send", name, arg: "Check examples", text: "Check examples",
        draftId: name || "normal", chatId: panel.chat.id, composer: state.composer };
      await panel.receiveMessage(panel.view, packet);
      await panel.receiveMessage(panel.view, packet);
      for (let i = 0; i < 600 && panel.runs.get(panel.chat.id); i++) await new Promise(r => setTimeout(r, 50));
      assert.ok(posted.some(m => m.type === "draftResult" && m.draftId === packet.draftId && m.accepted));
      assert.equal(panel.chat.messages.at(-1).content, "Finished");
    }
    assert.deepEqual(offered, [[false, false], [false, false], [true, true], [false, false]]);
    assert.equal(reviews, 1);
    log("PASS /direct hides workers, a fresh task can propose a split and a lone scout stays local");

    // A worker can complete an assignment after updating just its example.
    // A skipped move must also prevent a reset of the only working copy.
    const rotation = ["staged.txt", "sample.txt", "totals.txt"];
    for (const name of rotation) fs.writeFileSync(path.join(next, name), "original", { flag: "wx" });
    const readNext = (/** @type {string} */ name) => fs.readFileSync(path.join(next, name), "utf8");
    const rotateFrom = panel.chat.messages.length;
    const rotateClient = { reply: async (/** @type {any} */ req) => {
      req.beforeSend?.();
      const last = req.messages.at(-1);
      if (last.role === "tool") return { content: "Checked", calls: [], finishReason: "stop" };
      const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args) =>
        ({ id, name, arguments: JSON.stringify(args) });
      const write = (/** @type {string} */ name) => call(name, "write_file", { path: name, content: "updated" });
      const parent = req.tools.some((/** @type {any} */ t) => t.function.name === "delegate");
      return { content: "", finishReason: "tool_calls", calls: parent ? [
        call("stage", "delegate", { role: "Stage", task: "Update the sample only", mode: "edit", paths: rotation.slice(0, 2) }),
        call("totals", "delegate", { role: "Totals", task: "Update the totals", mode: "edit", paths: rotation.slice(2) }),
        call("publish", "move_item", { from: rotation[0], to: "published.txt" }),
        write(rotation[0]), write("published.txt"),
      ] : [write(last.content.includes("Update the sample only") ? rotation[1] : rotation[2])] };
    } };
    panel.client = () => rotateClient;
    panel.post();
    await panel.receiveMessage(panel.view, { type: "send", text: "Prepare the files", draftId: "rotation", chatId: panel.chat.id,
      composer: posted.filter(m => m.type === "state").at(-1).composer });
    for (let i = 0; i < 600 && panel.runs.get(panel.chat.id); i++) await new Promise(r => setTimeout(r, 50));
    const rotated = panel.chat.messages.slice(rotateFrom);
    assert.equal(rotated.at(-1).content, "Checked");
    assert.deepEqual(rotated.filter((/** @type {any} */ m) => m.role === "tool")
      .map((/** @type {any} */ m) => !!m.meta?.failed), [false, false, true, true, true]);
    assert.deepEqual(rotation.map(readNext), ["original", "updated", "updated"]);
    assert.equal(fs.existsSync(path.join(next, "published.txt")), false);
    assert.equal(rotated.flatMap((/** @type {any} */ m) => panel.messageChanges(m)).length, 2);
    await panel.undoTask(rotateFrom);
    assert.deepEqual(rotation.map(readNext), ["original", "original", "original"]);
    assert.equal(fs.existsSync(path.join(next, "published.txt")), false);
    log("PASS a skipped move keeps the original intact and Undo restores just the two saved edits");

    // A normal second Send can continue a worker without starting a second
    // unrelated one. Each iteration owns its own backup and Undo.
    let blue = "", phase = 0, workers = 0, earlier = false, turnList = false;
    const stages = ["sample.txt", "totals.txt"];
    const counts = { ...panel.chat.usage };
    const ongoing = { reply: async (/** @type {any} */ req) => {
      req.beforeSend?.();
      const last = req.messages.at(-1);
      const usage = req.worker ? { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, cached_tokens: 22 } : undefined;
      if (last.role === "tool") return { content: "Finished", calls: [], finishReason: "stop", usage };
      if (!req.worker) {
        if (phase) turnList = last.content.includes(blue) && last.content.includes(stages[0]) && last.content.includes(stages[1]);
        return { content: "", finishReason: "tool_calls", calls: (phase ? ["blue"] : ["blue", "mint"]).map((name, i) =>
          ({ name: "delegate", id: name + phase, arguments: JSON.stringify({
            role: name, task: phase ? "One more pass on blue" : "First pass on " + name, mode: "edit",
            paths: [stages[i]], ...(phase ? { resume: blue } : {}),
          }) })) };
      }
      workers++;
      const index = last.content.includes("blue") ? 0 : 1;
      if (phase) {
        const history = JSON.stringify(req.messages.slice(0, -1));
        earlier = history.includes("First pass on blue") && !history.includes("First pass on mint");
      }
      return { content: "", finishReason: "tool_calls", usage, calls: [{ name: "edit_file", id: "save" + phase + index,
        arguments: JSON.stringify({ path: stages[index], old_text: phase ? "first" : "original", new_text: phase ? "second" : "first" }) }] };
    } };
    panel._client = ongoing;
    panel.client = () => ongoing;
    const starts = [];
    for (phase = 0; phase < 2; phase++) {
      const startAt = panel.chat.messages.length;
      starts.push(startAt);
      panel.post();
      await panel.receiveMessage(panel.view, { type: "send", text: phase ? "Continue blue" : "Handle both", draftId: "pass" + phase,
        chatId: panel.chat.id, composer: posted.filter(m => m.type === "state").at(-1).composer });
      for (let i = 0; i < 600 && panel.runs.get(panel.chat.id); i++) await new Promise(r => setTimeout(r, 50));
      const receipts = panel.chat.messages.slice(startAt).filter((/** @type {any} */ m) => m.role === "tool");
      assert.equal(receipts.length, phase ? 1 : 2);
      assert.ok(receipts[0].meta.worker, receipts[0].content);
      if (!phase) blue = receipts[0].meta.worker;
      else assert.equal(receipts[0].meta.worker, blue);
      assert.deepEqual(stages.map(readNext), [phase ? "second" : "first", "first"]);
    }
    assert.ok(turnList && earlier);
    assert.equal(workers, 3);
    assert.equal(panel.childRuns.size, 0);
    log("PASS two real editor saves and a solo continuation use the correct private context");
    const usage = panel.store.read(panel.chat.id).usage;
    for (const [field, delta] of Object.entries({ workerRuns: 3, workerResumes: 1, workerRequests: 6,
      workerPrompt: 180, workerCached: 132, subagentTokens: 240, tokens: 240 })) {
      assert.equal(usage[field] - (counts[field] || 0), delta, field);
    }
    log("PASS saved diagnostics count six requests across three jobs with reported cache hits");
    await panel.undoTask(starts[1]);
    assert.deepEqual(stages.map(readNext), ["first", "first"]);
    await panel.undoTask(starts[0]);
    assert.deepEqual(stages.map(readNext), ["original", "original"]);
    log("PASS Undo all restores one iteration at a time after a worker resumes");
    const stale = panel.chat.messages.length;
    panel.post();
    await panel.receiveMessage(panel.view, { type: "send", text: "Check the old assignment", draftId: "retry-blue",
      chatId: panel.chat.id, composer: posted.filter(m => m.type === "state").at(-1).composer });
    for (let i = 0; i < 600 && panel.runs.get(panel.chat.id); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(workers, 3);
    assert.equal(turnList, false);
    assert.equal(panel.chat.messages.slice(stale).find((/** @type {any} */ m) => m.role === "tool").meta.failed, true);
    assert.deepEqual(stages.map(readNext), ["original", "original"]);
    log("PASS a stale worker ID after Undo cannot start another editor or change a file");
  } catch (error) { log("!!! " + String(error instanceof Error ? error.stack : error)); }
  finally {
    own.window.showWarningMessage = warning;
    own.window.showInformationMessage = info;
    policy.apply(new Map(), "");
    log("=== end");
  }
};
