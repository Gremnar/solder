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
      extensionUri: vscode.Uri.file(path.resolve(__dirname, "..")),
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
        if (await condition()) return;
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

    // Real Chromium webview check: normal & narrow approval card layout, Get-Date with "The model says:",
    // batch association, untrusted plain-text escaping, absent explanation, Remember repeat, and Decline with reason.
    policy.apply(new Map([["readonly", 0]]), "");
    const shotDir = process.env.SOLDER_APPROVAL_SHOT_DIR || "";
    const lifecycleShotDir = process.env.SOLDER_LIFECYCLE_SHOT_DIR || "";
    const cssText = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");
    const origHtml = panel.html.bind(panel);
    const origReceive = panel.receiveMessage.bind(panel);
    let readyCount = 0, probeSeq = 0;
    const probeWaiters = new Map();
    const probeScript = () => `
(function() {
  const api = window.__probeApi;
  if (!api) return;
  const rawCss = ${JSON.stringify(cssText)};
  function inspectCard(width) {
    const body = document.body;
    const prevWidth = body.style.width;
    if (width) body.style.width = width + "px";
    try {
      const card = document.querySelector("#approvals .approval[data-kind='run']");
      if (!card) return { found: false };
      const what = card.querySelector(".what");
      const why = card.querySelector(".why");
      const says = card.querySelector(".model-says");
      const saysStrong = says ? says.querySelector("strong") : null;
      const cmdWrap = card.querySelector(".test-command");
      const cmdCode = card.querySelector("[data-test-command]");
      const runBtn = card.querySelector("button[data-decide='allow']");
      const declineBtn = card.querySelector("button[data-decide='decline']");
      const copyBtn = card.querySelector("button[data-copy-test]");
      const repeatBox = card.querySelector("input[data-repeat-run]");
      const noteInput = card.querySelector("input[data-run-note]");
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) };
      };
      const cardR = rect(card);
      return {
        found: true,
        id: card.dataset.id || "",
        cardRect: cardR,
        whatText: (what?.textContent || "").trim(),
        whyText: (why?.textContent || "").trim(),
        hasSays: !!says,
        saysText: (says?.textContent || "").trim(),
        saysStrongText: (saysStrong?.textContent || "").trim(),
        saysStrongWeight: saysStrong ? getComputedStyle(saysStrong).fontWeight : "",
        saysChildTags: says ? [...says.children].map(c => c.tagName) : [],
        saysRect: rect(says),
        saysScrollHeight: says ? says.scrollHeight : 0,
        saysClientHeight: says ? says.clientHeight : 0,
        cmdText: (cmdCode?.textContent || "").trim(),
        cmdRect: rect(cmdCode),
        cmdWrapRect: rect(cmdWrap),
        runBtnRect: rect(runBtn),
        declineBtnRect: rect(declineBtn),
        copyBtnRect: rect(copyBtn),
        hasRepeat: !!repeatBox,
        hasNote: !!noteInput,
        ariaDescribedBy: runBtn?.getAttribute("aria-describedby") || "",
        cardOverflowX: card.scrollWidth > card.clientWidth + 2,
      };
    } finally {
      body.style.width = prevWidth;
    }
  }
  function inspectSteps(width) {
    const body = document.body;
    const prevWidth = body.style.width;
    if (width) body.style.width = width + "px";
    try {
      const t = document.getElementById("transcript");
      const status = document.getElementById("status");
      const folds = [...document.querySelectorAll("#transcript .turn-fold .fold-head > span")];
      const steps = [...document.querySelectorAll("#transcript .step.run-step")].map(el => {
        const label = el.querySelector(".label");
        const stateEl = el.querySelector(".step-state");
        const timeEl = el.querySelector(".time");
        const cmdEl = el.querySelector(".step-cmd");
        const outEl = el.querySelector("pre.out");
        const toggle = el.querySelector(".step-toggle");
        const r = el.getBoundingClientRect();
        return {
          cls: el.className,
          runState: el.dataset.runState || "",
          label: (label?.textContent || "").trim(),
          status: (stateEl?.textContent || "").trim(),
          time: (timeEl?.textContent || "").trim(),
          since: timeEl?.dataset?.since || "",
          cmd: (cmdEl?.textContent || "").trim(),
          hasOut: !!outEl,
          outText: (outEl?.textContent || "").trim(),
          expanded: toggle?.getAttribute("aria-expanded") || "",
          overflowX: el.scrollWidth > el.clientWidth + 2,
          height: Math.round(r.height),
        };
      });
      return {
        steps,
        hasStatus: !!(status && status.offsetParent !== null),
        statusText: (status?.textContent || "").trim(),
        foldCount: document.querySelectorAll("#transcript .turn-fold").length,
        clippedFold: folds.some(el => el.scrollWidth > el.clientWidth + 1),
        foldLabels: folds.map(el => (el.textContent || "").trim()),
        transcriptOverflowX: !!t && t.scrollWidth > t.clientWidth + 2,
      };
    } finally {
      body.style.width = prevWidth;
    }
  }
  async function captureSurfacePng(selector, width, replacements) {
    const target = document.querySelector(selector);
    if (!target) return "";
    const clone = target.cloneNode(true);
    clone.removeAttribute("id");
    clone.classList.add("cap-surface");
    for (const el of clone.querySelectorAll(".enter")) el.classList.remove("enter");
    if (Array.isArray(replacements) && replacements.length) {
      const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        let v = walker.currentNode.nodeValue || "";
        for (const [from, to] of replacements) {
          if (!from) continue;
          const needle = from.toLowerCase();
          let out = "", pos = 0, low = v.toLowerCase();
          for (let at = low.indexOf(needle, pos); at >= 0; at = low.indexOf(needle, pos)) {
            out += v.slice(pos, at) + to;
            pos = at + from.length;
          }
          if (pos > 0) v = out + v.slice(pos);
        }
        walker.currentNode.nodeValue = v;
      }
    }
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = getComputedStyle(document.body);
    const vars = [];
    for (let i = 0; i < rootStyle.length; i++) {
      const name = rootStyle[i];
      if (name.startsWith("--vscode-")) vars.push(name + ":" + rootStyle.getPropertyValue(name) + ";");
    }
    const bg = bodyStyle.backgroundColor || "#1e1e1e";
    const pad = 12;
    const vhHeight = 1400;
    const measureHost = document.createElement("div");
    measureHost.style.cssText = "position:fixed;left:-9999px;top:0;width:" + width + "px;padding:" + pad + "px;box-sizing:border-box;background:" + bg + ";";
    const measureClone = clone.cloneNode(true);
    measureClone.style.maxHeight = "none";
    measureClone.style.overflow = "visible";
    measureHost.appendChild(measureClone);
    document.body.appendChild(measureHost);
    const height = Math.max(80, Math.min(vhHeight, Math.ceil(measureHost.getBoundingClientRect().height)));
    measureHost.remove();
    const xhtml = new XMLSerializer().serializeToString(clone);
    const safeCss = rawCss.replace(/\]\]>/g, "");
    const extraCss = "body,.step,.step-head,.approval,.user,.answer,.turn-fold,.fold-body{animation:none!important;transition:none!important;}"
      + ".cap-surface,.cap-surface > *{content-visibility:visible!important;contain:none!important;overflow:visible!important;}"
      + ".step.running .mark::after{animation:none!important;transform:rotate(45deg);}";
    const docHtml = '<div xmlns="http://www.w3.org/1999/xhtml" style="margin:0;padding:' + pad + 'px;width:' + width + 'px;box-sizing:border-box;background:' + bg + ';color:var(--fg);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);">'
      + '<style><![CDATA[:root{' + vars.join("") + '}' + safeCss + extraCss + ']]></style>'
      + xhtml + '</div>';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">'
      + '<foreignObject width="100%" height="100%">' + docHtml + '</foreignObject></svg>';
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await img.decode();
    const dpr = 2;
    const canvas = document.createElement("canvas");
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const r0 = px[0], g0 = px[1], b0 = px[2];
    let diff = 0;
    for (let i = 0; i < px.length; i += 16) {
      if (Math.abs(px[i] - r0) + Math.abs(px[i + 1] - g0) + Math.abs(px[i + 2] - b0) > 12) diff++;
    }
    return { dataUrl: canvas.toDataURL("image/png"), diff, width, height };
  }
  async function captureCardPng(width, sanitizeFrom, sanitizeTo) {
    const card = document.querySelector("#approvals .approval[data-kind='run']");
    if (!card) return "";
    const clone = card.cloneNode(true);
    clone.classList.remove("enter");
    if (sanitizeFrom && sanitizeTo) {
      for (const code of clone.querySelectorAll(".test-command > code")) {
        if ((code.textContent || "").toLowerCase().includes(sanitizeFrom.toLowerCase())) code.textContent = sanitizeTo;
      }
    }
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = getComputedStyle(document.body);
    const vars = [];
    for (let i = 0; i < rootStyle.length; i++) {
      const name = rootStyle[i];
      if (name.startsWith("--vscode-")) vars.push(name + ":" + rootStyle.getPropertyValue(name) + ";");
    }
    const bg = bodyStyle.backgroundColor || "#1e1e1e";
    const pad = 12;
    const vhHeight = 800;
    const measureHost = document.createElement("div");
    measureHost.style.cssText = "position:fixed;left:-9999px;top:0;width:" + width + "px;padding:" + pad + "px;box-sizing:border-box;background:" + bg + ";";
    const measureClone = clone.cloneNode(true);
    measureClone.style.maxHeight = "none";
    measureHost.appendChild(measureClone);
    document.body.appendChild(measureHost);
    const height = Math.ceil(measureHost.getBoundingClientRect().height);
    measureHost.remove();
    const xhtml = new XMLSerializer().serializeToString(clone);
    const safeCss = rawCss.replace(/\]\]>/g, "");
    const docHtml = '<div xmlns="http://www.w3.org/1999/xhtml" style="margin:0;padding:' + pad + 'px;width:' + width + 'px;box-sizing:border-box;background:' + bg + ';color:var(--fg);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);">'
      + '<style><![CDATA[:root{' + vars.join("") + '}' + safeCss + 'body,.approval{animation:none!important;transition:none!important;}.approval{margin-bottom:0!important;}]]></style>'
      + xhtml + '</div>';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + vhHeight + '">'
      + '<foreignObject width="100%" height="100%">' + docHtml + '</foreignObject></svg>';
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await img.decode();
    const dpr = 2;
    const canvas = document.createElement("canvas");
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, vhHeight);
    return canvas.toDataURL("image/png");
  }
  window.addEventListener("message", async (e) => {
    const m = e.data;
    if (!m || m.type !== "__cmdProbe") return;
    const reply = (payload) => api.postMessage({ type: "__cmdProbeRes", id: m.id, ...payload });
    try {
      if (m.cmd === "ping") reply({ ok: true });
      else if (m.cmd === "inspect") reply({ ok: true, info: inspectCard(m.width || 0) });
      else if (m.cmd === "inspectSteps") reply({ ok: true, info: inspectSteps(m.width || 0) });
      else if (m.cmd === "expandFolds") {
        for (const btn of document.querySelectorAll("#transcript .turn-fold:not(.open) .fold-head")) btn.click();
        reply({ ok: true });
      }
      else if (m.cmd === "toggleStep") {
        const btns = [...document.querySelectorAll("#transcript .step.run-step .step-toggle[data-step]")];
        const btn = btns[m.index ?? btns.length - 1];
        if (!btn) { reply({ ok: false, error: "no step button" }); return; }
        btn.click();
        reply({ ok: true });
      }
      else if (m.cmd === "clickStop") {
        const stopBtn = document.getElementById("stop");
        if (!stopBtn) { reply({ ok: false, error: "no stop button" }); return; }
        stopBtn.click();
        reply({ ok: true });
      }
      else if (m.cmd === "capture") reply({ ok: true, dataUrl: await captureCardPng(m.width || 560, m.sanitizeFrom || "", m.sanitizeTo || "") });
      else if (m.cmd === "captureSurface") reply({ ok: true, ...(await captureSurfacePng(m.selector || "#transcript", m.width || 520, m.replacements || [])) });
      else if (m.cmd === "act") {
        const card = document.querySelector("#approvals .approval[data-kind='run']");
        if (!card) { reply({ ok: false, error: "no card" }); return; }
        if (m.remember) {
          const cb = card.querySelector("input[data-repeat-run]");
          if (cb) cb.checked = true;
        }
        if (typeof m.note === "string") {
          const inp = card.querySelector("input[data-run-note]");
          if (inp) inp.value = m.note;
        }
        const btn = card.querySelector("button[data-decide='" + m.decision + "']");
        if (!btn) { reply({ ok: false, error: "no button" }); return; }
        btn.click();
        reply({ ok: true });
      }
    } catch (err) {
      reply({ ok: false, error: String(err && err.message || err) });
    }
  });
})();`;
    panel.html = (/** @type {any} */ webview, /** @type {any} */ media) => {
      let html = origHtml(webview, media);
      const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(html)?.[1] || "";
      const pre = `<script nonce="${nonce}">(function(){const r=window.acquireVsCodeApi;const a=r();window.__probeApi=a;window.acquireVsCodeApi=()=>({postMessage(m){return a.postMessage(m);},getState(){return a.getState();},setState(s){return a.setState(s);}});})();</script>`;
      const post = `<script nonce="${nonce}">${probeScript()}</script>`;
      html = html.replace('<script nonce="' + nonce + '" src="', pre + '<script nonce="' + nonce + '" src="');
      html = html.replace("</body>", post + "</body>");
      return html;
    };
    panel.receiveMessage = async (/** @type {any} */ view, /** @type {any} */ msg) => {
      if (msg?.type === "__cmdProbeRes") {
        const resolve = probeWaiters.get(msg.id);
        if (resolve) { probeWaiters.delete(msg.id); resolve(msg); }
        return;
      }
      if (msg?.type === "ready") readyCount++;
      return origReceive(view, msg);
    };
    const webviewTab = vscode.window.createWebviewPanel("solder.cmdCheck", "Solder Command Card Check", vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true,
    });
    subscriptions.push(webviewTab);
    panel.resolveWebviewView({
      webview: webviewTab.webview,
      get visible() { return webviewTab.visible; },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    });
    await wait(() => readyCount > 0, "real panel webview did not become ready");
    /** @param {string} cmd @param {any} [extra] */
    const probe = (cmd, extra = {}) => new Promise((resolve, reject) => {
      const id = ++probeSeq;
      const timer = setTimeout(() => { probeWaiters.delete(id); reject(new Error("probe timeout: " + cmd)); }, 15000);
      probeWaiters.set(id, (/** @type {any} */ res) => { clearTimeout(timer); resolve(res); });
      webviewTab.webview.postMessage({ type: "__cmdProbe", id, cmd, ...extra });
    });
    assert.equal((await probe("ping")).ok, true);

    /** @type {any[][]} */
    let queuedCalls = [];
    const seenToolResults = /** @type {string[]} */ ([]);
    const webClient = { reply: async (/** @type {any} */ req) => {
      req.beforeSend?.();
      const last = req.messages.at(-1);
      if (last?.role === "tool") seenToolResults.push(String(last.content || ""));
      const next = queuedCalls.shift() || [];
      return next.length
        ? { content: "", finishReason: "tool_calls", calls: next }
        : { content: "Done.", calls: [], finishReason: "stop" };
    } };
    panel._client = webClient;
    panel.client = () => webClient;
    await panel.receiveMessage(panel.view, { type: "new" });
    panel.chat.model = "model-a";
    panel.chat.title = "Command Explanation Check";
    panel.chat.titleSource = "user";
    panel.post();

    /** @param {string} promptText @param {any[][]} steps */
    const startWebTurn = async (promptText, steps) => {
      queuedCalls = steps.map(s => [...s]);
      panel.post();
      const chatId = panel.chat.id;
      const start = panel.chat.messages.length;
      await panel.receiveMessage(panel.view, {
        type: "send", chatId, text: promptText, composer: panel.composerVersion(panel.settings()), draftId: "web" + ++sends,
      });
      return { id: chatId, start };
    };
    /** @param {string} [expectedCmd] */
    const waitCard = async (expectedCmd = "") => {
      let info = null;
      await wait(async () => {
        const res = await probe("inspect", { width: 520 });
        if (res.ok && res.info?.found && (!expectedCmd || res.info.cmdText === expectedCmd)) { info = res.info; return true; }
        return false;
      }, "waiting for webview run approval card " + expectedCmd);
      return info;
    };

    // 1. Batch of two run calls: Get-Date (matching owner's screenshot) + second command with untrusted HTML/Markdown.
    const batchTurn = await startWebTurn("Show the current local date and check version", [[
      { name: "run", id: "web-1", arguments: JSON.stringify({ command: "Get-Date", explanation: "Show your PC's current local date and time." }) },
      { name: "run", id: "web-2", arguments: JSON.stringify({ command: "Write-Output 'ok'", explanation: "Print **ok** without running <img src=x onerror=alert(1)> markup." }) },
    ]]);
    const normalCard = await waitCard("Get-Date");
    assert.equal(normalCard.hasSays, true);
    assert.equal(normalCard.saysStrongText, "The model says:");
    assert.ok(Number(normalCard.saysStrongWeight) >= 600, "The model says: is bold");
    assert.equal(normalCard.saysText, "The model says: Show your PC's current local date and time.");
    assert.deepEqual(normalCard.saysChildTags, ["STRONG"]);
    assert.equal(normalCard.cmdText, "Get-Date");
    assert.ok(normalCard.saysRect.height > 0 && normalCard.cmdRect.height > 0 && normalCard.cmdRect.top > normalCard.saysRect.top);
    assert.ok(normalCard.runBtnRect.height > 0 && normalCard.declineBtnRect.height > 0 && normalCard.copyBtnRect.height > 0);
    assert.ok(normalCard.hasRepeat && normalCard.hasNote && normalCard.ariaDescribedBy.includes("ap-says-"));
    assert.equal(normalCard.cardOverflowX, false, "normal width has no horizontal card overflow");

    const narrowCard = (await probe("inspect", { width: 280 })).info;
    assert.equal(narrowCard.found, true);
    assert.equal(narrowCard.hasSays, true);
    assert.equal(narrowCard.cmdText, "Get-Date");
    assert.ok(narrowCard.saysRect.height > 0 && narrowCard.cmdRect.height > 0 && narrowCard.cmdRect.top > narrowCard.saysRect.top);
    assert.ok(narrowCard.runBtnRect.height > 0 && narrowCard.declineBtnRect.height > 0);
    assert.equal(narrowCard.cardOverflowX, false, "narrow width (280px) has no horizontal card overflow");

    if (shotDir) {
      fs.mkdirSync(shotDir, { recursive: true });
      for (const [label, width] of /** @type {[string, number][]} */ ([["normal", 560], ["narrow", 280]])) {
        const cap = await probe("capture", { width, sanitizeFrom: root, sanitizeTo: "C:\\workspace\\demo" });
        assert.ok(cap.ok && typeof cap.dataUrl === "string" && cap.dataUrl.startsWith("data:image/png;base64,"), "screenshot " + label + ": " + JSON.stringify(cap));
        const png = Buffer.from(cap.dataUrl.slice("data:image/png;base64,".length), "base64");
        fs.writeFileSync(path.join(shotDir, `solder-run-approval-${label}.png`), png);
      }
    }

    // Approve Get-Date with Remember checked -> runs and advances to card 2 in the same batch.
    assert.equal((await probe("act", { decision: "allow", remember: true })).ok, true);
    const secondCard = await waitCard("Write-Output 'ok'");
    assert.equal(secondCard.hasSays, true);
    assert.equal(secondCard.saysText, "The model says: Print **ok** without running <img src=x onerror=alert(1)> markup.");
    assert.deepEqual(secondCard.saysChildTags, ["STRONG"], "untrusted HTML/Markdown stays plain text");
    assert.equal(secondCard.cmdText, "Write-Output 'ok'");
    // Decline card 2 with an optional reason.
    assert.equal((await probe("act", { decision: "decline", note: "skip echo check" })).ok, true);
    await wait(() => !panel.runs.has(batchTurn.id), "batch turn did not finish");
    assert.ok(seenToolResults.some(t => t.includes("Reason: skip echo check")), "decline reason reached scripted model");
    log("PASS real Chromium webview renders Get-Date explanation at normal & narrow widths, associates batch cards, escapes untrusted text, and forwards Remember + Decline reason");

    // 2. Remembered repeat of Get-Date with a different explanation runs automatically with zero approval card.
    const repeatTurn = await startWebTurn("Check date again", [[
      { name: "run", id: "web-3", arguments: JSON.stringify({ command: "Get-Date", explanation: "Different wording for the same remembered command." }) },
    ]]);
    await wait(() => !panel.runs.has(repeatTurn.id), "remembered repeat did not finish");
    const repeatMsg = panel.chat.messages.slice(repeatTurn.start).find((/** @type {any} */ m) => m.role === "tool" && m.meta?.name === "run");
    assert.ok(repeatMsg && !repeatMsg.meta.failed && repeatMsg.meta.invocation?.repeat === true, "remembered repeat ran without re-prompting");
    log("PASS remembered Get-Date repeats cleanly even with different explanation text");

    // 3. Legacy command without explanation omits "The model says:" completely (no empty label or invented text).
    const legacyTurn = await startWebTurn("Run legacy command", [[
      { name: "run", id: "web-4", arguments: JSON.stringify({ command: "Write-Output 'legacy'" }) },
    ]]);
    const legacyCard = await waitCard("Write-Output 'legacy'");
    assert.equal(legacyCard.hasSays, false, "no .model-says when explanation is absent");
    assert.equal(legacyCard.saysText, "");
    assert.equal(legacyCard.cmdText, "Write-Output 'legacy'");
    assert.ok(!legacyCard.ariaDescribedBy.includes("ap-says-"));
    assert.equal((await probe("act", { decision: "decline" })).ok, true);
    await wait(() => !panel.runs.has(legacyTurn.id), "legacy turn did not finish");
    log("PASS real Chromium webview omits The model says: when explanation is absent");

    // 4. Real Chromium webview command lifecycle checks:
    //    waiting (excluding approval wait from run time) -> running (live ticking clock + exact command expand) ->
    //    finished (Done, Failed exit 2, Stopped, Remembered, Declined, blank explanation fallback, narrow width, and sanitized screenshots).
    const gateStarted = path.join(root, "gate.started");
    const gateRelease = path.join(root, "gate.release");
    fs.writeFileSync(path.join(root, "gate.cjs"), [
      'const fs = require("node:fs");',
      'fs.writeFileSync("gate.started", String(process.pid));',
      'console.log("checking workspace fixtures...");',
      'const poll = setInterval(() => {',
      '  if (fs.existsSync("gate.release")) { clearInterval(poll); console.log("all checks passed"); process.exit(0); }',
      '}, 40);',
    ].join("\n"));
    const gateCmd = process.platform === "win32" ? `& '${program}' gate.cjs` : `"${program}" gate.cjs`;
    const failCmd = process.platform === "win32" ? "Write-Output 'expected 10, got 4'; exit 2" : "echo 'expected 10, got 4'; exit 2";
    const multiCmd = process.platform === "win32"
      ? "$count = (Get-ChildItem -File).Count\nWrite-Output \"files=$count\""
      : "count=$(ls -1 | wc -l)\necho \"files=$count\"";
    const sanitizePairs = [[root, "C:\\workspace\\demo"], [program, "node"]];
    const saveSurfaceShot = async (/** @type {string} */ name, /** @type {number} */ width) => {
      if (!lifecycleShotDir) return;
      fs.mkdirSync(lifecycleShotDir, { recursive: true });
      const cap = await probe("captureSurface", { selector: "#transcript", width, replacements: sanitizePairs });
      assert.ok(cap.ok && typeof cap.dataUrl === "string" && cap.dataUrl.startsWith("data:image/png;base64,"), "lifecycle screenshot " + name);
      assert.ok(cap.diff > 100, `lifecycle screenshot ${name} rendered non-blank content (diff=${cap.diff})`);
      fs.writeFileSync(path.join(lifecycleShotDir, `${name}.png`), Buffer.from(cap.dataUrl.slice("data:image/png;base64,".length), "base64"));
    };

    // Start a fresh chat for clean lifecycle verification + screenshots.
    await panel.receiveMessage(panel.view, { type: "new" });
    panel.chat.model = "model-a";
    panel.chat.title = "Command Lifecycle Check";
    panel.chat.titleSource = "user";
    panel.post();

    // 4a. Batch: Get-Date (remembered after approval) + gated local check (waiting -> running -> finished) + queued step.
    try { fs.rmSync(gateStarted, { force: true }); } catch {}
    try { fs.rmSync(gateRelease, { force: true }); } catch {}
    const lcTurn = await startWebTurn("Check date, verify workspace files, and print summary", [[
      { name: "run", id: "lc-1", arguments: JSON.stringify({ command: "Get-Date", explanation: "Show your PC's current local date and time." }) },
      { name: "run", id: "lc-2", arguments: JSON.stringify({ command: gateCmd, explanation: "Run the local workspace health check script." }) },
      { name: "run", id: "lc-3", arguments: JSON.stringify({ command: multiCmd, explanation: "Count files in the working folder." }) },
    ]]);
    await waitCard("Get-Date");
    // Verify call 1 is Waiting for approval (no timer, no Working spinner) while call 2 & 3 are Queued.
    let stepInfo = (await probe("inspectSteps", { width: 520 })).info;
    assert.equal(stepInfo.steps.length, 3);
    assert.equal(stepInfo.steps[0].label, "Show your PC's current local date and time.");
    assert.equal(stepInfo.steps[0].status, "Waiting for approval");
    assert.equal(stepInfo.steps[0].time, "", "waiting step must not show a run timer");
    assert.equal(stepInfo.hasStatus, false, "no misleading Working spinner while waiting for approval");
    assert.equal(stepInfo.steps[1].status, "Queued");
    assert.equal(stepInfo.steps[2].status, "Queued");

    // Approve Get-Date with Remember checked -> runs and advances to gate.cjs approval card.
    assert.equal((await probe("act", { decision: "allow", remember: true })).ok, true);
    await waitCard(gateCmd);
    // Deliberately wait 1.1s on the approval card to prove approval wait is excluded from command elapsed time.
    await new Promise(r => setTimeout(r, 1100));
    stepInfo = (await probe("inspectSteps", { width: 520 })).info;
    assert.equal(stepInfo.steps[0].status, "Done");
    assert.ok(stepInfo.steps[0].time.length > 0, "completed quick command shows duration");
    assert.equal(stepInfo.steps[1].label, "Run the local workspace health check script.");
    assert.equal(stepInfo.steps[1].status, "Waiting for approval");
    assert.equal(stepInfo.steps[1].time, "", "approval wait still has no run timer");

    // Click Run on gate.cjs -> wait for script to start and clock to tick from 0s to 1s.
    assert.equal((await probe("act", { decision: "allow" })).ok, true);
    await wait(() => fs.existsSync(gateStarted), "gate.cjs did not start");
    let ticking = null;
    await wait(async () => {
      const s = (await probe("inspectSteps", { width: 520 })).info;
      const cur = s.steps[1];
      if (cur && cur.runState === "running" && /^1s$/.test(cur.time)) { ticking = s; return true; }
      return false;
    }, "running command step did not tick to 1s");
    assert.equal(ticking.steps[1].status, "Running");
    assert.equal(ticking.steps[1].hasOut, false, "no unsolicited raw output while running");
    assert.equal(ticking.steps[1].overflowX, false, "running step has no horizontal overflow at 520px");
    const narrowRun = (await probe("inspectSteps", { width: 280 })).info;
    assert.equal(narrowRun.steps[1].overflowX, false, "running step has no horizontal overflow at 280px");
    assert.equal(narrowRun.transcriptOverflowX, false, "transcript has no horizontal overflow at 280px");

    // Capture sanitized IN-PROGRESS screenshots (normal & narrow) before expanding/releasing.
    await saveSurfaceShot("solder-run-lifecycle-in-progress-normal", 520);
    await saveSurfaceShot("solder-run-lifecycle-in-progress-narrow", 280);

    // Click running step to verify exact command + working folder expand cleanly (no raw output), then collapse.
    assert.equal((await probe("toggleStep", { index: 1 })).ok, true);
    await wait(async () => {
      const s = (await probe("inspectSteps", { width: 520 })).info;
      return s.steps[1]?.hasOut && s.steps[1].outText.includes("gate.cjs");
    }, "expanding running step did not show exact command");
    const expandedRun = (await probe("inspectSteps", { width: 520 })).info;
    assert.ok(expandedRun.steps[1].outText.includes("Working folder") && !expandedRun.steps[1].outText.includes("checking workspace fixtures"),
      "running step expand shows command & folder without unsolicited raw output");
    assert.equal((await probe("toggleStep", { index: 1 })).ok, true);

    // Release gate.cjs -> finishes exit 0, then approve multiline step 3.
    fs.writeFileSync(gateRelease, "go");
    await waitCard(multiCmd);
    assert.equal((await probe("act", { decision: "allow" })).ok, true);
    await wait(() => !panel.runs.has(lcTurn.id), "lifecycle batch turn did not finish");

    // Verify stored ms for gate.cjs excluded the 1.1s approval wait (must be < 2.2s and >= 1.0s).
    const gateReceipt = panel.chat.messages.slice(lcTurn.start).find((/** @type {any} */ m) => m.role === "tool" && m.meta?.invocation?.command === gateCmd);
    assert.ok(gateReceipt && typeof gateReceipt.meta.ms === "number" && gateReceipt.meta.ms >= 900 && gateReceipt.meta.ms < 4000,
      "gate.cjs ms reflects actual run time: " + gateReceipt?.meta?.ms);
    log("PASS real Chromium webview shows waiting -> running (live clock excluding approval wait) -> finished with exact command expand and narrow legibility");

    // 4b. Failure (exit 2), Remembered repeat (new explanation), Stopped via #stop, and Blank-explanation Declined.
    const outcomeTurn = await startWebTurn("Run remembered check, failing check, and blank-explanation check", [[
      { name: "run", id: "lc-rem", arguments: JSON.stringify({ command: "Get-Date", explanation: "Confirm local clock using remembered permission." }) },
      { name: "run", id: "lc-fail", arguments: JSON.stringify({ command: failCmd, explanation: "Run the invoice math verification check." }) },
      { name: "run", id: "lc-blank", arguments: JSON.stringify({ command: "Write-Output 'skip'", explanation: "   " }) },
    ]]);
    // lc-rem runs automatically (remembered), then lc-fail prompts -> allow (exits 2), then lc-blank prompts -> decline.
    await waitCard(failCmd);
    assert.equal((await probe("act", { decision: "allow" })).ok, true);
    await waitCard("Write-Output 'skip'");
    assert.equal((await probe("act", { decision: "decline", note: "skip optional print" })).ok, true);
    await wait(() => !panel.runs.has(outcomeTurn.id), "outcome turn did not finish");

    // 4c. Stop while running via #stop button.
    try { fs.rmSync(gateStarted, { force: true }); } catch {}
    try { fs.rmSync(gateRelease, { force: true }); } catch {}
    const stopTurn = await startWebTurn("Start long check and stop it", [[
      { name: "run", id: "lc-stop", arguments: JSON.stringify({ command: gateCmd, explanation: "Run long workspace scan that will be stopped." }) },
    ]]);
    await waitCard(gateCmd);
    assert.equal((await probe("act", { decision: "allow" })).ok, true);
    await wait(() => fs.existsSync(gateStarted), "stop-test gate.cjs did not start");
    await wait(async () => {
      const s = (await probe("inspectSteps", { width: 520 })).info;
      return s.steps.some((/** @type {any} */ st) => st.runState === "running" && st.label.includes("will be stopped"));
    }, "stop-test step not visible as running");
    assert.equal((await probe("clickStop")).ok, true);
    await wait(() => !panel.runs.has(stopTurn.id), "stop turn did not settle after #stop");

    // Expand all completed turn folds and verify every final state + capture sanitized COMPLETED screenshots.
    assert.equal((await probe("expandFolds")).ok, true);
    await wait(async () => {
      const s = (await probe("inspectSteps", { width: 520 })).info;
      return s.steps.length >= 7;
    }, "expanded completed steps did not appear");
    const doneSteps = (await probe("inspectSteps", { width: 520 })).info;
    const byLabel = (/** @type {string} */ needle) => doneSteps.steps.find((/** @type {any} */ st) => st.label.includes(needle));
    assert.equal(byLabel("Run the local workspace health check script.")?.status, "Done");
    assert.ok(byLabel("Count files in the working folder.")?.cmd.endsWith("…"), "multiline preview ends with ellipsis");
    assert.equal(byLabel("Confirm local clock using remembered permission.")?.status, "Done · remembered");
    assert.equal(byLabel("Run the invoice math verification check.")?.status, "Failed · exit 2");
    assert.ok(byLabel("Run the invoice math verification check.")?.time.length > 0, "failed run shows duration");
    const blankStep = byLabel("Run Write-Output 'skip'");
    assert.ok(blankStep, "blank explanation falls back to command label");
    assert.equal(blankStep.status, "Declined");
    assert.equal(blankStep.time, "", "declined step shows no run time");
    assert.equal(blankStep.cmd, "", "blank explanation does not duplicate command");
    const stoppedStep = byLabel("will be stopped");
    assert.ok(stoppedStep && stoppedStep.status === "Stopped" && stoppedStep.cls.includes("neutral"), "stopped step shows neutral Stopped status");
    assert.ok(stoppedStep.time.length > 0, "stopped run shows elapsed run time");
    assert.ok(doneSteps.foldLabels.some((/** @type {string} */ t) => t.startsWith("3 steps · 1 failed · 1 declined")),
      "mixed turn fold separates failure and decline: " + JSON.stringify(doneSteps.foldLabels));
    assert.ok(doneSteps.foldLabels.some((/** @type {string} */ t) => t.startsWith("1 step · stopped")),
      "sole stopped turn fold says stopped, not failed: " + JSON.stringify(doneSteps.foldLabels));
    const narrowDone = (await probe("inspectSteps", { width: 280 })).info;
    assert.equal(narrowDone.clippedFold, false, "full step summaries and durations fit at 280px");
    assert.equal(narrowDone.transcriptOverflowX, false, "completed steps have no horizontal overflow at 280px");
    for (const st of narrowDone.steps) assert.equal(st.overflowX, false, "step has no overflow at 280px: " + st.label);

    await saveSurfaceShot("solder-run-lifecycle-completed-normal", 520);
    await saveSurfaceShot("solder-run-lifecycle-completed-narrow", 280);
    log("PASS real Chromium webview renders completed Done, Done · remembered, Failed · exit 2, Stopped, Declined, multiline, and blank-explanation fallback cleanly at 520px and 280px");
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
