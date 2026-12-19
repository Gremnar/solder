// @ts-nocheck
"use strict";
// Real VS Code integration check for Solder Live Preview & Integrated Browser localhost handoff.
// Run with: `node check/run.js preview` (see check/README.md).
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
let REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "preview.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(150); } return fn(); }

// A page for the asset checks: a relative stylesheet, script and images (one in a sibling folder), and a script that
// reports what loaded, and the page's base, by throwing "RESULT {...}" for the preview's error bridge to capture.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const REPORT = `<script>window.addEventListener("load",()=>{const q=(s)=>document.querySelector(s);` +
  `throw new Error("RESULT "+JSON.stringify({base:document.baseURI,` +
  `css:q("#d")?getComputedStyle(q("#d")).color:"",app:window.APPJS===1,i:q("#i")?q("#i").naturalWidth:-1,j:q("#j")?q("#j").naturalWidth:-1,` +
  `early:window.EARLY}));});</script>`;
const assetPage = (beforeHead, inHead) => `<!doctype html><html>${beforeHead}<head>${inHead}<link rel="stylesheet" href="style.css"><script src="app.js"></script></head>` +
  `<body><div id="d">x</div><img id="i" src="img/a.png"><img id="j" src="../shared/b.png">${REPORT}</body></html>`;
function writeAssets(dir) {
  fs.mkdirSync(path.join(dir, "img"), { recursive: true });
  fs.mkdirSync(path.join(dir, "..", "shared"), { recursive: true });
  fs.writeFileSync(path.join(dir, "style.css"), "#d{color:rgb(1, 2, 3)}");
  fs.writeFileSync(path.join(dir, "app.js"), "window.APPJS=1;");
  fs.writeFileSync(path.join(dir, "img", "a.png"), PNG);
  fs.writeFileSync(path.join(dir, "..", "shared", "b.png"), PNG);
}

exports.run = async function () {
  fs.writeFileSync(LOG, `=== preview ${new Date().toISOString()}\n`);
  try { await Promise.race([main(), sleep(150000).then(() => log("!!! timed out"))]); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  await ext.activate();
  check("activates", ext.isActive);

  const cmds = new Set(await vscode.commands.getCommands(true));
  for (const id of ["solder.previewFile", "solder.preview.reload", "solder.preview.openSource", "solder.preview.openInBrowser", "solder.preview.sendErrors"]) {
    check(`command registered: ${id}`, cmds.has(id));
  }

  const loaded = Object.keys(require.cache).filter((key) => /[\\/]src[\\/]policy\.js$/i.test(key));
  if (loaded.length) REPO = path.dirname(path.dirname(loaded[0]));
  const { SolderPanel } = require(path.join(REPO, "src", "panel.js"));

  const cfg = vscode.workspace.getConfiguration("solder");
  const prevReadOnly = cfg.inspect("readOnly")?.globalValue;
  const prevAutoPreview = cfg.inspect("autoPreview")?.globalValue;
  await cfg.update("readOnly", false, vscode.ConfigurationTarget.Global);
  await cfg.update("autoPreview", true, vscode.ConfigurationTarget.Global);

  const panel = new SolderPanel({
    secrets: { get: async () => "", store: async () => {}, delete: async () => {} },
    globalState: { get: () => undefined, update: async () => {} },
    subscriptions: [],
    extension: ext,
    globalStorageUri: vscode.Uri.file(path.join(T, "gs-preview")),
    storageUri: undefined,
    extensionUri: ext.extensionUri,
  }, { appendLine() {}, show() {} });
  panel.refreshModels = async () => {};

  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const host = panel.host();
  let callN = 0;
  const ctx = () => ({ chat: panel.chat, call: { id: "pcall-" + (++callN) } });

  try {
    // Block the real host at its write lock, then change the conditions it saw.
    const target = path.join(ws, "queued.txt");
    fs.writeFileSync(target, "original");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    for (const reason of ["stop", "typing"]) {
      const controller = new AbortController();
      let pending;
      await panel.pathLock.withPaths([target], async () => {
        pending = host.runTool("write_file", { path: target, content: "replacement" }, { ...ctx(), signal: controller.signal });
        if (reason === "stop") controller.abort();
        else {
          const edit = new vscode.WorkspaceEdit();
          edit.insert(doc.uri, doc.positionAt(0), "typed ");
          await vscode.workspace.applyEdit(edit);
        }
      });
      const result = await pending;
      check("Queued write refused after " + reason, result.failed && !result.change &&
        fs.readFileSync(target, "utf8") === "original" && doc.getText() === (reason === "stop" ? "original" : "typed original"), result);
    }
    await doc.save();

    const report = "x".repeat(12000) + "end";
    const sibling = { done: true, label: "Finished scout", failed: false, output: report };
    const active = { running: "second", subagents: new Map([["second", sibling]]) };
    const calls = ["first", "second"].map((id) => ({ id, function: { name: "delegate", arguments: '{"role":"Audit","task":"Inspect"}' } }));
    const messages = [{ role: "user", content: "Audit" }, { role: "assistant", tool_calls: calls }];
    let shown;
    const mock = { chat: { id: "ui", messages }, runs: { get: () => active },
      view: { webview: { postMessage: (msg) => { shown = msg.output; } } } };
    const row = panel.items.call(mock).items.find((m) => m.id === "second");
    panel.sendStepOutput.call(mock, "second");
    check("A completed sibling stops its clock and exposes its report before the first finishes",
      !row.pending && !row.running && row.summary === sibling.label && shown === report);
    messages.push({ role: "tool", tool_call_id: "second", meta: { name: "delegate" }, content: report });
    panel.items.call(mock);
    panel.sendStepOutput.call(mock, "second");
    check("A recorded report keeps its tail without a cached progress row", !active.subagents.size && shown === report);

    // 0. Open an existing text file in Group 1 so we can verify Live Preview opens in the SAME group without splitting.
    const existingPath = path.join(ws, "existing.txt");
    fs.writeFileSync(existingPath, "hello\n");
    const existingDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(existingPath));
    await vscode.window.showTextDocument(existingDoc, { viewColumn: vscode.ViewColumn.One, preview: false });
    const groupsBefore = vscode.window.tabGroups.all.length;

    // 1. Writing a broken HTML file proactively auto-opens Live Preview and captures the runtime JS error into a chip.
    const brokenHtml = "<!doctype html><html><head><title>Demo</title></head><body><h1>Demo</h1><script>throw new Error('boom-preview-42');</script></body></html>";
    const w1 = await host.runTool("write_file", { path: "demo.html", content: brokenHtml }, ctx());
    check("write_file demo.html succeeded", !w1.failed && !!w1.change?.path, w1);
    check("first auto-opened HTML tool result appends one-time offline Live Preview note",
      /Solder opened demo\.html in offline Live Preview/.test(w1.output) && /network\/CDN loads are blocked/.test(w1.output),
      w1.output);

    const gotErr = await until(() => panel.attachments.find((a) => a.kind === "preview" && /boom-preview-42/.test(a.text)), 10000);
    check("proactive Live Preview auto-opened and captured runtime JS error into composer chip (no vscode-webview noise)",
      !!gotErr && gotErr.failed === true && /Preview · demo\.html · 1 error/.test(gotErr.label)
        && !/vscode-webview:\/\//i.test(gotErr.text) && panel.preview.currentFile().toLowerCase().endsWith("demo.html"),
      { chip: gotErr, currentFile: panel.preview.currentFile() });
    check("Live Preview opened in existing editor group without splitting",
      vscode.window.tabGroups.all.length === groupsBefore
        && vscode.window.tabGroups.all[0].tabs.some((t) => /Preview: demo\.html/.test(t.label)),
      { groupsBefore, groupsNow: vscode.window.tabGroups.all.length, tabs: vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label)) });

    // 2. Editing demo.html to fix the error reloads the SAME preview panel in place and auto-clears the error chip.
    const e1 = await host.runTool("edit_file", { path: "demo.html", old_text: "throw new Error('boom-preview-42');", new_text: "document.body.dataset.ok = 'yes';" }, ctx());
    check("edit_file demo.html succeeded", !e1.failed, e1);
    check("subsequent edit to already-noted HTML file omits duplicate Live Preview note",
      !/Solder opened .*Live Preview/.test(e1.output),
      e1.output);

    const cleared = await until(() => !panel.attachments.some((a) => a.kind === "preview"), 8000);
    const previewTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => /Preview: demo\.html/.test(t.label));
    check("in-place live reload auto-cleared the preview error chip with a single reused tab",
      cleared && previewTabs.length === 1 && !panel.preview.currentErrors(),
      { cleared, tabCount: previewTabs.length, errs: panel.preview.currentErrors() });

    // 3. Writing an unbuilt Vite/React template shell does NOT hijack the preview tab.
    const viteShell = "<!doctype html><html><body><div id='root'></div><script type='module' src='/src/main.tsx'></script></body></html>";
    const wVite = await host.runTool("write_file", { path: "vite-index.html", content: viteShell }, ctx());
    await sleep(600);
    check("unbuilt Vite/TSX template shell does not auto-open or hijack Live Preview",
      panel.preview.currentFile().toLowerCase().endsWith("demo.html") && !/Solder opened .*Live Preview/.test(wVite.output),
      { current: panel.preview.currentFile(), out: wVite.output });

    // 4. Closing the preview tab mutes auto-open for demo.html on subsequent edits; manual previewFile re-opens it.
    panel.preview._panel.dispose(); // deliver the actual tab dismissal, not a host replacement
    await sleep(300);
    await host.runTool("edit_file", { path: "demo.html", old_text: "<h1>Demo</h1>", new_text: "<h1>Demo 2</h1>" }, ctx());
    await sleep(600);
    check("dismissed file does not auto-reopen on later edits", !panel.preview.currentFile(), panel.preview.currentFile());

    // The editor title's Add preview selection button follows solder.previewCanSelect, which the host sets on each open.
    const own = require("node:module").createRequire(path.join(REPO, "src", "panel.js"))("vscode");
    const canSelect = [];
    const realCommand = own.commands.executeCommand;
    own.commands.executeCommand = (id, ...rest) => {
      if (id === "setContext" && rest[0] === "solder.previewCanSelect") canSelect.push(rest[1]);
      return realCommand.call(own.commands, id, ...rest);
    };
    await panel.onMessage({ type: "previewFile", path: "demo.html" });
    await sleep(400);
    check("manual previewFile re-opens previously dismissed file",
      panel.preview.currentFile().toLowerCase().endsWith("demo.html"),
      panel.preview.currentFile());
    check("a trusted workspace's HTML Live Preview shows Add preview selection",
      canSelect.at(-1) === true && panel.preview.selectable() === true && vscode.workspace.isTrusted,
      { canSelect, selectable: panel.preview.selectable(), trusted: vscode.workspace.isTrusted });

    // 5. Scratch SVG preview via previewFile + fenced code snippet preview via previewCode.
    const scratchDir = panel.tools.scratchPath(panel.chat.id);
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, "chart.svg"), "<svg viewBox='0 0 20 20' onload=\"throw new Error('svg-script-ran')\"><circle cx='10' cy='10' r='8'/></svg>");
    await panel.onMessage({ type: "previewFile", path: "scratch/chart.svg" });
    await sleep(400);
    // Scripts off, shown by what VS Code was given: an SVG page has no error bridge, so a chip could never tell. The
    // webview won't run scripts, the page's own CSP refuses them, nothing of the bridge is in it, and Add preview
    // selection (which needs the bridge) has nothing to read.
    const svgHtml = panel.preview._panel?.webview?.html || "";
    const svgSelection = await panel.preview.selection();
    check("scratch SVG opens in Live Preview via relative scratch/ path with scripts off",
      panel.preview.currentFile().toLowerCase().endsWith("chart.svg")
        && panel.preview._panel?.webview?.options?.enableScripts === false
        && /script-src (?:&#39;|')none(?:&#39;|')/.test(svgHtml) && !/script-src[^;"]*unsafe-inline/.test(svgHtml)
        && !/acquireVsCodeApi/.test(svgHtml) && svgHtml.includes("svg-script-ran") && svgSelection === null,
      { file: panel.preview.currentFile(), scripts: panel.preview._panel?.webview?.options?.enableScripts,
        csp: (/script-src[^;"]*/.exec(svgHtml) || [""])[0], bridge: /acquireVsCodeApi/.test(svgHtml), selection: svgSelection });
    check("SVG Live Preview hides Add preview selection", canSelect.at(-1) === false && panel.preview.selectable() === false,
      { canSelect, selectable: panel.preview.selectable() });

    const outsideHtml = path.join(T, "outside-preview.html");
    fs.writeFileSync(outsideHtml, "<!doctype html><html><body><h1>Outside</h1></body></html>");
    const outsideOk = await panel.openPreviewFile(outsideHtml, { focus: false });
    check("openPreviewFile refuses files outside workspace and scratch",
      outsideOk === false && panel.preview.currentFile().toLowerCase().endsWith("chart.svg"),
      { outsideOk, current: panel.preview.currentFile() });

    // 5-. The user's own Preview command asks before a file outside the workspace, then opens it static, limited to its
    // folder; a file too large says so. Solder's own window is answered here, as the user would.
    const { previewFromCommand } = require(path.join(REPO, "src", "extension.js"));
    const asked = [];
    const oldWarning = own.window.showWarningMessage;
    const answer = (yes) => { own.window.showWarningMessage = async (text, options, ...buttons) => {
      asked.push({ text: String(text), modal: !!options?.modal, buttons }); return yes && buttons.includes("Preview") ? "Preview" : undefined; }; };
    const outsideTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => /Preview: outside-preview\.html/.test(t.label));
    const big = path.join(ws, "big-preview.html");
    try {
      answer(false);
      await vscode.commands.executeCommand("solder.previewFile", vscode.Uri.file(outsideHtml));
      await sleep(500);
      check("the Preview command asks, in a modal, before a file outside the workspace, and No opens nothing",
        asked.length === 1 && asked[0].modal && asked[0].buttons.join() === "Preview" && /outside-preview\.html/.test(asked[0].text) && !outsideTabs().length,
        { asked, tabs: outsideTabs().length });
      answer(true);
      await vscode.commands.executeCommand("solder.previewFile", vscode.Uri.file(outsideHtml));
      check("after Yes, the Preview command opens the outside file", !!(await until(() => outsideTabs().length, 5000)) && asked.length === 2, { asked });
      await previewFromCommand(panel, vscode.Uri.file(outsideHtml));
      await sleep(300);
      const shownOptions = panel.preview._panel?.webview?.options;
      const shownHtml = panel.preview._panel?.webview?.html || "";
      check("it opens static: scripts off, only its own folder readable, no bridge",
        panel.preview.currentFile().toLowerCase() === path.resolve(outsideHtml).toLowerCase() && shownOptions?.enableScripts === false
          && (shownOptions?.localResourceRoots || []).map((u) => u.fsPath.toLowerCase()).join() === T.toLowerCase()
          && /script-src (?:&#39;|')none(?:&#39;|')/.test(shownHtml) && !/acquireVsCodeApi/.test(shownHtml),
        { file: panel.preview.currentFile(), scripts: shownOptions?.enableScripts, roots: (shownOptions?.localResourceRoots || []).map((u) => u.fsPath) });
      check("a page pinned static hides Add preview selection", canSelect.at(-1) === false && panel.preview.selectable() === false,
        { canSelect, selectable: panel.preview.selectable() });
      fs.writeFileSync(big, "x".repeat(5 * 1024 * 1024 + 1));
      answer(false);
      await vscode.commands.executeCommand("solder.previewFile", vscode.Uri.file(big));
      check("a workspace file too large to preview says so, not the workspace message",
        /big-preview\.html.*larger than 5 MB/.test(asked.at(-1)?.text || "") && !/workspace or scratch/.test(asked.at(-1)?.text || ""), asked.at(-1));
    } finally {
      own.window.showWarningMessage = oldWarning;
      own.commands.executeCommand = realCommand;
      for (const tab of outsideTabs()) { try { await vscode.window.tabGroups.close(tab); } catch {} }
      fs.rmSync(big, { force: true });
    }

    await panel.onMessage({ type: "previewCode", lang: "html", text: "<!doctype html><html><body><h2>Snippet</h2></body></html>" });
    await sleep(400);
    check("fenced HTML code snippet opens in Live Preview",
      panel.preview._current?.snippet && /Snippet/.test(panel.preview._current.snippet),
      panel.preview._current?.shown);

    // 5a. Markdown auto-open, internal file exclusions (AGENTS.md / .solder/skills/*.md), manual preview override, and md snippet.
    const wMd = await host.runTool("write_file", { path: "report.md", content: "# Summary\n\n- [x] Done\n" }, ctx());
    check("write_file report.md succeeded", !wMd.failed, wMd);
    check("first auto-opened Markdown tool result appends one-time rendered Live Preview note (no HTML CDN line)",
      /Solder opened report\.md rendered in Live Preview/.test(wMd.output) && !/CDN loads are blocked/.test(wMd.output),
      wMd.output);
    await sleep(400);
    check("Markdown file auto-opens rendered in Live Preview in existing group without splitting",
      panel.preview.currentFile().toLowerCase().endsWith("report.md")
        && panel.preview._current?.kind === "md"
        && vscode.window.tabGroups.all.length === groupsBefore,
      { file: panel.preview.currentFile(), kind: panel.preview._current?.kind, groups: vscode.window.tabGroups.all.length });

    const prevCompaction = panel.chat.compaction;
    panel.chat.compaction = { through: 2, summary: "recap" };
    const eMd = await host.runTool("edit_file", { path: "report.md", old_text: "Done", new_text: "Verified" }, ctx());
    panel.chat.compaction = prevCompaction;
    check("new compaction epoch re-emits one-time Live Preview note on next edit",
      /Solder opened report\.md rendered in Live Preview/.test(eMd.output),
      eMd.output);

    const rulesArgs = { path: "AGENTS.md", content: "# Project rules\n" };
    const wAgents = await host.runTool("write_file", rulesArgs, { ...ctx(), reason: host.needsApproval("write_file", rulesArgs) });
    check("An approved rules write succeeds", !wAgents.failed, wAgents.output);
    await sleep(400);
    check("internal AGENTS.md does not auto-open or hijack Live Preview",
      panel.preview.currentFile().toLowerCase().endsWith("report.md") && !/Solder opened .*Live Preview/.test(wAgents.output),
      { current: panel.preview.currentFile(), out: wAgents.output });

    await panel.onMessage({ type: "previewFile", path: "AGENTS.md" });
    await sleep(400);
    check("manual previewFile can still preview excluded internal Markdown files",
      panel.preview.currentFile().toLowerCase().endsWith("agents.md") && panel.preview._current?.kind === "md",
      panel.preview.currentFile());

    await panel.onMessage({ type: "previewCode", lang: "markdown", text: "## Markdown Snippet\n\nRendered cleanly." });
    await sleep(400);
    check("fenced Markdown code snippet opens in Live Preview",
      panel.preview._current?.kind === "md" && /Markdown Snippet/.test(panel.preview._current?.snippet || ""),
      panel.preview._current?.shown);

    // 5b. Switching from an errored HTML file to a clean different HTML file clears the stale auto-attached Preview error chip.
    fs.writeFileSync(path.join(ws, "broken.html"), "<!doctype html><html><body><script>throw new Error('SWITCH_ERR');</script></body></html>");
    fs.writeFileSync(path.join(ws, "clean.html"), "<!doctype html><html><body><h1>Clean</h1></body></html>");
    await panel.preview.openFile(path.join(ws, "broken.html"), { preserveFocus: true });
    const hadBrokenChip = await until(() => panel.attachments.some((a) => a.kind === "preview" && a.failed && /SWITCH_ERR/.test(a.text)), 5000);
    check("broken.html attaches Preview error chip before file switch", !!hadBrokenChip, panel.attachments.map((a) => a.label));
    await panel.preview.openFile(path.join(ws, "clean.html"), { preserveFocus: true });
    const clearedOnSwitch = await until(() => !panel.attachments.some((a) => a.kind === "preview" && a.failed), 3000);
    check("switching Live Preview to clean.html clears prior broken.html error chip", !!clearedOnSwitch, panel.attachments.map((a) => a.label));

    // 5c. Relative scripts, styles and images load from the file's folder (a workspace subfolder, with the document's
    // own relative <base>, and this chat's scratch area), and a <base> that hides its href after a slash or a quote,
    // before <head> or inside it, doesn't move the page offsite.
    const assetReport = async (file) => {
      const opened = await panel.openPreviewFile(file, { focus: false });
      const res = await until(() => panel.preview._current?.errors?.find((e) => /RESULT/.test(e.message)), 10000);
      try { return { opened, seen: JSON.parse(String(res?.message || "").replace(/^.*?RESULT /, "")) }; } catch { return { opened, seen: null }; }
    };
    const loads = (r) => r.opened && r.seen && r.seen.css === "rgb(1, 2, 3)" && r.seen.app && r.seen.i === 1 && r.seen.j === 1;
    const site = path.join(ws, "site", "sub");
    writeAssets(site);
    fs.writeFileSync(path.join(site, "index.html"), assetPage("", ""));
    let seen = await assetReport(path.join(site, "index.html"));
    check("workspace subfolder HTML loads its relative CSS, JS and images (one in ../shared)", loads(seen), seen);
    fs.writeFileSync(path.join(site, "relbase.html"), assetPage("", '<base href="./">'));
    seen = await assetReport(path.join(site, "relbase.html"));
    check("a document's own relative <base href=\"./\"> keeps its assets loading", loads(seen), seen);
    const scratchSite = path.join(scratchDir, "site", "inner");
    writeAssets(scratchSite);
    fs.writeFileSync(path.join(scratchSite, "page.html"), assetPage("", ""));
    seen = await assetReport(path.join(scratchSite, "page.html"));
    check("scratch HTML loads its relative CSS, JS and images", loads(seen), seen);
    for (const [label, tag] of [["base/href", '<base/href="https://example.invalid/">'], ["title=\"x\"href", '<base title="x"href="https://example.invalid/">']]) {
      for (const where of ["before <head>", "inside <head>"]) {
        const file = path.join(site, `evil-${label.replace(/\W+/g, "-")}-${where.replace(/\W+/g, "-")}.html`);
        fs.writeFileSync(file, where === "before <head>" ? assetPage(tag, "") : assetPage("", tag));
        seen = await assetReport(file);
        check(`external <${label}=…> ${where} is neutralised: the base stays the file's folder and its assets load`,
          loads(seen) && /vscode-resource|vscode-cdn/i.test(seen.seen.base) && /\/site\/sub\/$/i.test(seen.seen.base), seen);
      }
    }

    // 5d. The review's probe: an unquoted value holding =" in <head> (`<head title=x=">`) ends the tag where Chromium
    // ends it, so a base, script or stylesheet straight after it still comes after Solder's policy and base.
    const probeHead = '<head title=x=">';
    const probePage = (payload) => `<!doctype html><html>${probeHead}${payload}<meta a=""><link rel="stylesheet" href="style.css">` +
      `<script src="app.js"></script></head><body><div id="d">x</div><img id="i" src="img/a.png"><img id="j" src="../shared/b.png">${REPORT}</body></html>`;
    fs.writeFileSync(path.join(site, "probe-base.html"), probePage('<base href="https://example.invalid/">'));
    seen = await assetReport(path.join(site, "probe-base.html"));
    check(`${probeHead} then an external <base>: the base stays the file's folder and its assets load`,
      loads(seen) && /vscode-resource|vscode-cdn/i.test(seen.seen.base) && /\/site\/sub\/$/i.test(seen.seen.base), seen);
    fs.writeFileSync(path.join(site, "probe-script.html"), probePage(
      "<script>window.EARLY=document.querySelector('meta[http-equiv=Content-Security-Policy]')&&/vscode-resource|vscode-cdn/i.test(document.baseURI)?1:0;</script>"));
    seen = await assetReport(path.join(site, "probe-script.html"));
    check(`${probeHead} then a script: the script runs after Solder's policy and base are in place`, loads(seen) && seen.seen.early === 1, seen);
    fs.writeFileSync(path.join(site, "probe-link.html"), probePage('<link rel="stylesheet" href="https://example.invalid/x.css">'));
    seen = await assetReport(path.join(site, "probe-link.html"));
    const blocked = await until(() => panel.preview._current?.errors?.find((e) => e.kind === "csp" && /example\.invalid/.test(e.message)), 5000);
    check(`${probeHead} then an external stylesheet: Solder's policy blocks it, and local assets still load`, loads(seen) && !!blocked,
      { seen, errors: panel.preview._current?.errors?.map((e) => e.message.slice(0, 120)) });

    // 5e. The test suite's page shapes (test/preview-shapes.js), read by this Chromium's own parser (DOMParser, which
    // fetches nothing): Solder's output always has its policy in the head and its policy and base before any of the
    // page's base, script, link, style or meta. The suite's second reading of HTML is held to Chromium too, on pages
    // with Solder's head put naively after the first "<head…>": wherever it passes one, Chromium must as well.
    const shapes = require(path.join(REPO, "test", "preview-shapes.js"));
    const previewLib = require(path.join(REPO, "src", "preview.js"));
    const cspSrc = "https://file+.vscode-resource.vscode-cdn.net";
    const esc = (t) => t.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#39;");
    const csp = previewLib.buildPreviewCsp(cspSrc, { allowScripts: false });
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">`;
    const ownHref = `${cspSrc}/c%3A/ws/`;
    const ownBase = `<base href="${ownHref}">`;
    const cases = [];
    for (const [label, shape] of shapes.SHAPES) {
      for (const what of ["base", "script", "link"]) {
        const page = shape(shapes.PAYLOADS[what]);
        const out = previewLib.preparePreviewHtml(page, { kind: "html", baseHref: ownHref, cspSource: cspSrc, reloadToken: "5", allowScripts: false });
        const at = page.search(/<head/i);
        const gt = at < 0 ? -1 : page.indexOf(">", at);
        const naive = gt < 0 ? "" : page.slice(0, gt + 1) + cspMeta + ownBase + page.slice(gt + 1);
        cases.push({ label: `${label} + ${what}`, out, naive, ref: naive ? shapes.solderHeadFirst(naive, cspMeta, ownBase) === "" : null });
      }
    }
    const verdict = `function verdict(out){if(!out)return null;const d=new DOMParser().parseFromString(out,"text/html");` +
      `const policy=[...d.querySelectorAll("meta")].find((m)=>(m.getAttribute("http-equiv")||"").toLowerCase()==="content-security-policy"&&m.getAttribute("content")===CSP);` +
      `if(!policy||!d.head||!d.head.contains(policy))return false;const els=[...d.querySelectorAll("base,script,link,style,meta")];let k=0;` +
      `if(out.startsWith(OWN)){const c=els[0];if(!c||c.localName!=="meta"||c.getAttribute("charset")!=="utf-8"||c.parentNode!==d.head)return false;k=1;}` +
      `const b=els[k+1];return els[k]===policy&&!!b&&b.localName==="base"&&b.getAttribute("href")===HREF&&d.querySelector("base[href]")===b;}`;
    const data = JSON.stringify({ CSP: csp, OWN: shapes.OWN_HEAD, HREF: ownHref, outs: cases.map((c) => c.out), naives: cases.map((c) => c.naive) }).replace(/</g, "\\u003c");
    fs.writeFileSync(path.join(site, "shapes.html"), `<!doctype html><html><head><title>shapes</title></head><body><script>` +
      `const D=${data};const CSP=D.CSP,OWN=D.OWN,HREF=D.HREF;${verdict}` +
      `window.addEventListener("load",()=>{const bad=[];D.outs.forEach((o,i)=>{if(verdict(o)!==true)bad.push(i);});` +
      `const naive=D.naives.map((o)=>{const v=verdict(o);return v===null?"-":v?"1":"0";}).join("");` +
      `throw new Error("SHAPES "+JSON.stringify({n:D.outs.length,bad,naive}));});</script></body></html>`);
    await panel.openPreviewFile(path.join(site, "shapes.html"), { focus: false });
    const shaped = await until(() => panel.preview._current?.errors?.find((e) => /SHAPES/.test(e.message)), 15000);
    let got = null;
    try { got = JSON.parse(String(shaped?.message || "").replace(/^.*?SHAPES /, "")); } catch { got = null; }
    check(`Chromium reads all ${cases.length} shaped pages with Solder's policy in the head, and its policy and base before the page's`,
      !!got && got.n === cases.length && got.bad.length === 0, got ? { n: got.n, bad: got.bad.map((i) => cases[i].label) } : shaped);
    const unsafe = got ? cases.filter((c, i) => c.ref === true && got.naive[i] === "0").map((c) => c.label) : ["no answer"];
    const stricter = got ? cases.filter((c, i) => c.ref === false && got.naive[i] === "1").map((c) => c.label) : [];
    const caught = got ? cases.filter((c, i) => c.ref === false && got.naive[i] === "0").length : 0;
    check("the suite's second reading of HTML never passes a naive page that Chromium fails", !!got && unsafe.length === 0 && caught > 0,
      { unsafe, caught, stricter });
    if (got && stricter.length) log("NOTE", `the suite's reading is stricter than Chromium on ${stricter.length} naive pages:`, stricter.join("; "));

    // 6. Live localhost dev-server detection from Terminal Bridge streaming chunks + strict URL validation.
    let release;
    const gate = new Promise((r) => { release = r; });
    const fakeTerm = { name: "dev" };
    const fakeExec = {
      commandLine: { value: "npm run dev" },
      read: async function* () {
        yield "\x1b[32m  VITE v5.4\x1b[0m\r\n  ➜  Local:   http://localhost:5173/\r\n";
        await gate;
      },
    };
    panel.captureTerminalStart({ terminal: fakeTerm, execution: fakeExec });
    const detected = await until(() => panel.activeServer && panel.activeServer.url === "http://localhost:5173/", 4000);
    check("live streaming terminal detects running localhost dev server before command exits",
      !!detected && panel.activeServer.label === "localhost:5173",
      panel.activeServer);

    const rejected = await panel.preview.openLocalhostUrl("https://example.com");
    check("openLocalhostUrl rejects non-localhost URLs", rejected === false, rejected);

    release();
    await panel.captureTerminalEnd({ terminal: fakeTerm, execution: fakeExec, exitCode: 0 });
    check("stopping dev server clears activeServer", panel.activeServer === null, panel.activeServer);

    // 7. Settings screen toggles solder.autoPreview off and stops proactive auto-open on a fresh HTML file.
    panel.preview.close();
    await panel.settingsScreen.open("advanced");
    await panel.settingsScreen.handle({ type: "settingsScreen", action: "set", field: "autoPreview", value: "off" });
    check("Settings screen turns autoPreview off", panel.settingsScreen.view?.autoPreview === "off", panel.settingsScreen.view?.autoPreview);
    const wQuiet = await host.runTool("write_file", { path: "quiet.html", content: "<!doctype html><html><body><p>Quiet</p></body></html>" }, ctx());
    await sleep(500);
    check("autoPreview=off prevents proactive auto-open on new HTML file",
      !panel.preview.currentFile() && !/Solder opened .*Live Preview/.test(wQuiet.output),
      { current: panel.preview.currentFile(), out: wQuiet.output });
    // Restore default
    await panel.settingsScreen.handle({ type: "settingsScreen", action: "set", field: "autoPreview", value: "on" });
    panel.settingsScreen.close();
  } finally {
    panel.preview.dispose();
    await cfg.update("readOnly", prevReadOnly, vscode.ConfigurationTarget.Global).catch(() => {});
    await cfg.update("autoPreview", prevAutoPreview, vscode.ConfigurationTarget.Global).catch(() => {});
    for (const f of ["existing.txt", "demo.html", "vite-index.html", "quiet.html", "broken.html", "clean.html", "report.md", "AGENTS.md"]) {
      try { fs.rmSync(path.join(ws, f), { force: true }); } catch {}
    }
    try { fs.rmSync(path.join(ws, "site"), { recursive: true, force: true }); } catch {}
  }
}
