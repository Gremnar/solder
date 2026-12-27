// @ts-nocheck
"use strict";
// Real-sidebar (`solder.chat` WebviewView) verification of panel interaction, overlays, validation,
// layout geometry across narrow/wide widths, and small UI fixes inside an isolated VS Code.
// Run via: node check/run.js panel-ux
// Optional env var: SOLDER_SHOT_DIR=<dir> writes unaltered webview PNG screenshots to that folder.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

let REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(os.tmpdir(), "solder-check");
const LOG = path.join(T, "panel-ux.log");
const SHOT_DIR = process.env.SOLDER_SHOT_DIR ? path.resolve(process.env.SOLDER_SHOT_DIR) : "";

const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gate = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

async function until(fn, ms = 12000, step = 30) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await sleep(step);
  }
  return fn();
}

function webviewProbeScript(cssText) {
  const cssLiteral = JSON.stringify(cssText || "");
  return `
(function() {
  const api = window.__probeApi;
  if (!api) return;
  const CSS_TEXT = ${cssLiteral};
  const input = document.getElementById("input");
  const transcript = document.getElementById("transcript");

  function rect(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) };
  }

  function overlapX(a, b) {
    if (!a || !b || a.width <= 0 || b.width <= 0) return 0;
    const verticalOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (verticalOverlap <= 1) return 0;
    return Math.max(0, +(Math.min(a.right, b.right) - Math.max(a.left, b.left)).toFixed(1));
  }

  async function renderShot(width, height, scrollY = 0) {
    const prevW = document.body.style.width;
    const prevH = document.body.style.height;
    document.body.style.width = width + "px";
    document.body.style.height = height + "px";
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const clone = document.documentElement.cloneNode(true);
    if (scrollY > 0) {
      const tClone = clone.querySelector("#transcript");
      if (tClone) {
        const inner = tClone.firstElementChild;
        if (inner) inner.style.transform = "translateY(-" + Math.round(scrollY) + "px)";
      }
    }
    // Sync live form values into cloned DOM attributes for serialization.
    const origInputs = document.querySelectorAll("input, textarea, select");
    const cloneInputs = clone.querySelectorAll("input, textarea, select");
    for (let i = 0; i < origInputs.length && i < cloneInputs.length; i++) {
      const o = origInputs[i], c = cloneInputs[i];
      if (o.tagName === "TEXTAREA") c.textContent = o.value;
      else if (o.tagName === "INPUT") {
        c.setAttribute("value", o.value);
        if (o.checked) c.setAttribute("checked", "");
      }
    }
    for (const s of clone.querySelectorAll("script, link[rel=stylesheet], meta[http-equiv=Content-Security-Policy]")) s.remove();
    // Resolve all active --vscode-* variables from the real VS Code theme onto :root.
    const cs = getComputedStyle(document.documentElement);
    const vars = [];
    for (let i = 0; i < cs.length; i++) {
      const prop = cs[i];
      if (prop.startsWith("--vscode-") || prop.startsWith("--")) {
        const val = cs.getPropertyValue(prop).trim();
        if (val) vars.push(prop + ":" + val + ";");
      }
    }
    const styleEl = document.createElement("style");
    styleEl.textContent = ":root{" + vars.join("") + "}\\n" + CSS_TEXT + "\\n" +
      "*,*::before,*::after{transition:none!important;animation:none!important}\\n" +
      "html,body{width:" + width + "px!important;height:" + height + "px!important;margin:0;overflow:hidden}\\n" +
      "pre .code-acts button{opacity:1!important}";
    clone.querySelector("head").appendChild(styleEl);
    const bodyClone = clone.querySelector("body");
    bodyClone.style.width = width + "px";
    bodyClone.style.height = height + "px";
    const xml = new XMLSerializer().serializeToString(clone);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
      '<foreignObject width="100%" height="100%">' + xml + '</foreignObject></svg>';
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await img.decode();
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    document.body.style.width = prevW;
    document.body.style.height = prevH;
    return canvas.toDataURL("image/png");
  }

  // Stub clipboard in webview so Copy tests never touch OS clipboard.
  try {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => {} },
      configurable: true,
    });
  } catch {}

  window.addEventListener("message", async (e) => {
    const m = e.data;
    if (!m || m.type !== "__probeCmd") return;
    const { id, cmd } = m;
    const reply = (payload) => api.postMessage({ type: "__probeRes", id, ...payload });
    try {
      if (cmd === "ping") {
        reply({ ok: true });
      } else if (cmd === "state") {
        if (m.paint) await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const chips = [...document.querySelectorAll("#chips .chip")].map(c => ({
          chip: c.dataset.chip || "",
          text: (c.textContent || "").trim(),
          on: c.classList.contains("on"),
        }));
        const queued = [...transcript.querySelectorAll(".user.queued")].map(u => (u.textContent || "").trim());
        const users = [...transcript.querySelectorAll(".user")].map(u => ({
          text: (u.textContent || "").trim(),
          queued: u.classList.contains("queued"),
          sending: u.classList.contains("sending"),
        }));
        const banner = document.getElementById("banner");
        const bannerBtns = [...banner.querySelectorAll("button")].map(b => ({ text: (b.textContent || "").trim(), open: b.dataset.open || "", dismiss: b.dataset.dismissAway || "" }));
        reply({
          inSettings: document.body.classList.contains("in-settings"),
          inSetup: document.body.classList.contains("in-setup"),
          inProjects: document.body.classList.contains("in-projects"),
          composerDisplay: getComputedStyle(document.getElementById("composer")).display,
          inputValue: input.value,
          sendIdle: document.getElementById("send").classList.contains("idle"),
          sendHidden: document.getElementById("send").classList.contains("hidden"),
          busy: document.body.classList.contains("busy"),
          hasSettingsDom: !!transcript.querySelector(".settings"),
          hasProjectsDom: !!transcript.querySelector(".projects"),
          hasSkillForm: !!document.getElementById("sf-skillName") || !!document.getElementById("pf-skillName"),
          settingsNotice: (document.getElementById("settings-notice")?.textContent || "").trim(),
          settingsNoticeKind: document.getElementById("settings-notice")?.className || "",
          scratchValue: document.getElementById("sf-scratchFolder")?.value ?? null,
          rounds: document.getElementById("sf-maxRounds")?.value ?? null,
          chips, queued, users,
          bannerHidden: banner.classList.contains("hidden"),
          bannerText: (banner.querySelector(".msg")?.textContent || "").trim(),
          bannerBtns,
          transcriptText: (transcript.textContent || "").slice(0, 2000),
        });
      } else if (cmd === "typeAndEnter") {
        input.focus();
        input.value = m.text || "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        reply({ ok: true });
      } else if (cmd === "click") {
        const el = document.querySelector(m.selector);
        if (el) el.click();
        reply({ clicked: !!el });
      } else if (cmd === "setFieldAndDone" || cmd === "setFieldAndEnter") {
        const field = document.querySelector(m.selector);
        if (!field) { reply({ ok: false }); return; }
        field.focus();
        field.value = m.value;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        if (cmd === "setFieldAndEnter") field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        else { field.blur(); document.getElementById("btn-done").click(); }
        if (m.tab) document.getElementById("stab-" + m.tab).click();
        reply({ ok: true });
      } else if (cmd === "scratchInfo") {
        const browse = transcript.querySelector('[data-sact="pickScratchFolder"]');
        const reset = transcript.querySelector('[data-sact="clearScratchFolder"]');
        const br = rect(browse), rr = rect(reset);
        const gap = br && rr ? +(rr.left - br.right).toFixed(1) : null;
        reply({
          hasBrowse: !!browse,
          hasReset: !!reset,
          browseClass: browse?.className || "",
          resetClass: reset?.className || "",
          parentClass: browse?.parentElement?.className || "",
          gap,
          scratchValue: document.getElementById("sf-scratchFolder")?.value ?? null,
        });
      } else if (cmd === "measureComposer") {
        const prevW = document.body.style.width;
        document.body.style.width = m.width + "px";
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        if (m.openMenu) {
          const btn = document.querySelector(m.openMenu);
          if (btn) btn.click();
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        const box = rect(document.querySelector(".box"));
        const row = document.querySelector(".row");
        const modelBtn = rect(document.getElementById("model-button"));
        const effortBtn = rect(document.getElementById("effort-button"));
        const attachT = rect(document.getElementById("attach-terminal"));
        const attachF = rect(document.getElementById("attach"));
        const send = rect(document.getElementById("send"));
        const stop = rect(document.getElementById("stop"));
        const modelMenu = document.getElementById("model-menu");
        const effortMenu = document.getElementById("effort-menu");
        const modelMenuRect = modelMenu && !modelMenu.classList.contains("hidden") ? rect(modelMenu) : null;
        const effortMenuRect = effortMenu && !effortMenu.classList.contains("hidden") ? rect(effortMenu) : null;
        const result = {
          width: m.width,
          box,
          rowOverflow: row ? row.scrollWidth > row.clientWidth + 1 : false,
          modelBtn, effortBtn, attachT, attachF, send, stop,
          modelEffortOverlap: overlapX(modelBtn, effortBtn),
          sendInBox: !send || send.width === 0 || (send.right <= box.right + 1 && send.right <= m.width + 1),
          stopInBox: !stop || stop.width === 0 || (stop.right <= box.right + 1 && stop.right <= m.width + 1),
          attachWidths: [attachT?.width || 0, attachF?.width || 0],
          modelMenuRect,
          effortMenuRect,
        };
        if (m.openMenu) document.body.click();
        document.body.style.width = prevW;
        reply(result);
      } else if (cmd === "measureCode") {
        const prevW = document.body.style.width;
        document.body.style.width = m.width + "px";
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const pre = transcript.querySelector("pre.shell");
        if (!pre) { document.body.style.width = prevW; reply({ found: false }); return; }
        const readBtns = () => {
          const p = rect(pre.querySelector(".paste"));
          const s = rect(pre.querySelector(".save"));
          const c = rect(pre.querySelector(".copy"));
          return {
            paste: p, save: s, copy: c,
            copyText: (pre.querySelector(".copy")?.textContent || "").trim(),
            pasteSaveGap: p && s ? +(s.left - p.right).toFixed(1) : null,
            saveCopyGap: s && c ? +(c.left - s.right).toFixed(1) : null,
            pasteSaveOverlap: overlapX(p, s),
            saveCopyOverlap: overlapX(s, c),
          };
        };
        const before = readBtns();
        pre.querySelector(".copy")?.click();
        await new Promise(r => setTimeout(r, 30));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const after = readBtns();
        document.body.style.width = prevW;
        reply({ found: true, width: m.width, before, after });
      } else if (cmd === "shot") {
        if (m.openMenu) {
          document.querySelector(m.openMenu)?.click();
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        if (m.clickCopy) {
          transcript.querySelector("pre.shell .copy")?.click();
          await new Promise(r => setTimeout(r, 30));
        }
        if (m.scrollTo) {
          const target = document.querySelector(m.scrollTo);
          if (target) target.scrollIntoView({ block: "center" });
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        const png = await renderShot(m.width || 380, m.height || 540, m.scrollTo ? transcript.scrollTop : 0);
        if (m.openMenu) document.body.click();
        reply({ png });
      } else {
        reply({ error: "unknown cmd: " + cmd });
      }
    } catch (err) {
      reply({ error: String(err && err.stack || err) });
    }
  });
})();
`;
}

exports.run = async function () {
  fs.writeFileSync(LOG, `=== panel-ux ${new Date().toISOString()}\n`);
  try {
    await Promise.race([main(), sleep(210000).then(() => log("!!! timed out"))]);
  } catch (e) {
    log("!!! harness", String(e && e.stack || e));
  }
  log("=== end");
};

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  await ext.activate();
  check("activates", ext.isActive);
  const loaded = Object.keys(require.cache).filter((key) => /[\\/]src[\\/]policy\.js$/i.test(key));
  if (loaded.length) REPO = path.dirname(path.dirname(loaded[0]));
  const { SolderPanel } = require(path.join(REPO, "src", "panel.js"));
  const { Engine } = require(path.join(REPO, "src", "engine.js"));
  const own = require("node:module").createRequire(path.join(REPO, "src", "panel.js"))("vscode");
  const cssText = fs.readFileSync(path.join(REPO, "media", "panel.css"), "utf8");

  const cfg = own.workspace.getConfiguration("solder");
  const prevReadOnly = cfg.inspect("readOnly")?.globalValue;
  const prevModel = cfg.inspect("model")?.globalValue;
  const prevEndpoint = cfg.inspect("endpoint")?.globalValue;
  const prevScratch = cfg.inspect("scratchFolder")?.globalValue;
  await cfg.update("readOnly", false, own.ConfigurationTarget.Global);
  await cfg.update("endpoint", "http://127.0.0.1:9/v1/chat/completions", own.ConfigurationTarget.Global);
  await cfg.update("model", "model-a", own.ConfigurationTarget.Global);
  await cfg.update("scratchFolder", "", own.ConfigurationTarget.Global);

  const infoToasts = [];
  const origInfo = own.window.showInformationMessage;
  const origWarn = own.window.showWarningMessage;
  own.window.showInformationMessage = async (msg) => { infoToasts.push(String(msg)); return undefined; };
  own.window.showWarningMessage = async (msg) => { infoToasts.push(String(msg)); return undefined; };

  // Capture the real `solder.chat` sidebar panel instance and inject probe into its real WebviewView.
  let panel = null;
  let readyCount = 0;
  let probeSeq = 0;
  const probeWaiters = new Map();
  const origResolve = SolderPanel.prototype.resolveWebviewView;
  const origProtoHtml = SolderPanel.prototype.html;
  const origProtoReceive = SolderPanel.prototype.receiveMessage;

  SolderPanel.prototype.html = function (webview, media) {
    let html = origProtoHtml.call(this, webview, media);
    const m = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(html);
    if (!m) return html;
    const nonce = m[1];
    // Allow data:image/svg+xml in img-src ONLY for the in-webview screenshot serializer when SHOT_DIR is set.
    if (SHOT_DIR) html = html.replace("img-src ", "img-src data: ");
    const pre = `<script nonce="${nonce}">(function(){const r=window.acquireVsCodeApi;const a=r();window.__probeApi=a;window.acquireVsCodeApi=()=>({postMessage(m){return a.postMessage(m);},getState(){return a.getState();},setState(s){return a.setState(s);}});})();</script>`;
    const post = `<script nonce="${nonce}">${webviewProbeScript(SHOT_DIR ? cssText : "")}</script>`;
    html = html.replace('<script nonce="' + nonce + '" src="', pre + '<script nonce="' + nonce + '" src="');
    html = html.replace("</body>", post + "</body>");
    return html;
  };
  SolderPanel.prototype.receiveMessage = async function (view, msg) {
    if (msg?.type === "__probeRes") {
      const resolve = probeWaiters.get(msg.id);
      if (resolve) { probeWaiters.delete(msg.id); resolve(msg); }
      return;
    }
    if (msg?.type === "ready") readyCount++;
    return origProtoReceive.call(this, view, msg);
  };
  SolderPanel.prototype.resolveWebviewView = function (view, ctx, token) {
    panel = this;
    return origResolve.call(this, view, ctx, token);
  };

  const saveShot = async (name, opts) => {
    if (!SHOT_DIR) return;
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const res = await probe("shot", opts);
    if (res.png && res.png.startsWith("data:image/png;base64,")) {
      const buf = Buffer.from(res.png.slice("data:image/png;base64,".length), "base64");
      fs.writeFileSync(path.join(SHOT_DIR, name), buf);
    }
  };

  let probe = null;
  try {
    // Open calc.ts in the real editor BEFORE focusing the real sidebar so activeTextEditor is calc.ts.
    const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const calcUri = vscode.Uri.file(path.join(ws, "calc.ts"));
    const cleanUri = vscode.Uri.file(path.join(ws, "clean.ts"));
    const calcDoc = await vscode.workspace.openTextDocument(calcUri);
    const calcEd = await vscode.window.showTextDocument(calcDoc, { preview: false });
    calcEd.selection = new vscode.Selection(0, 0, 0, 0);

    await vscode.commands.executeCommand("solder.chat.focus");
    await until(() => panel && panel.view && readyCount >= 1, 15000);
    check("real solder.chat sidebar WebviewView mounted", !!panel && !!panel.view);

    probe = (cmd, extra = {}) => new Promise((resolve, reject) => {
      const id = ++probeSeq;
      const timer = setTimeout(() => { probeWaiters.delete(id); reject(new Error("probe timeout: " + cmd)); }, 15000);
      probeWaiters.set(id, (res) => { clearTimeout(timer); resolve(res); });
      panel.view.webview.postMessage({ type: "__probeCmd", id, cmd, ...extra });
    });
    await probe("ping");

    panel.refreshModels = async () => {};
    panel.models = [
      { id: "model-a", name: "model-a" },
      { id: "model-long-preview-20250514", name: "model-long-preview-20250514" },
      { id: "model-long-preview-20250514-tools", name: "Model Long Preview (2025-05-14)" },
      { id: "model-assist", name: "Model Assist" },
    ];

    let replyPlan = async ({ onText }) => {
      onText("Done.");
      return { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, credits: null, ms: 20 };
    };
    const fakeClient = { endpoint: "http://127.0.0.1:9/v1/chat/completions", reply: (req) => replyPlan(req) };
    panel.client = () => fakeClient;
    panel._client = fakeClient;
    panel.post();
    panel.postEditor();
    await sleep(100);

    // ------------------------------------------------------------------
    // 1. Item 2: Real sidebar post-edit Enter (below caret, above caret, and real file-switch / selection controls)
    // ------------------------------------------------------------------
    {
      const chat = Engine.newChat();
      chat.model = "model-a"; chat.title = "Post-edit Enter"; chat.titleSource = "user";
      panel.chat = chat; panel.post(); await sleep(80);
      infoToasts.length = 0;

      // Turn 1: real edit_file on line 2 of calc.ts while caret stays at (0,0) with file chip on.
      let turn = 0;
      replyPlan = async ({ onText }) => {
        turn++;
        if (turn === 1) {
          return {
            content: "Fixing sum.",
            calls: [{ id: "e1", name: "edit_file", arguments: JSON.stringify({ path: "calc.ts", old_text: "let sum = missing;", new_text: "let sum = 0;" }) }],
            finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 15 }, credits: null, ms: 15,
          };
        }
        onText(turn === 2 ? "Fixed line 2." : "Verified line 2.");
        return { content: turn === 2 ? "Fixed line 2." : "Verified line 2.", calls: [], finishReason: "stop", usage: { prompt_tokens: 60, completion_tokens: 8 }, credits: null, ms: 15 };
      };
      const verBefore = calcDoc.version;
      await probe("typeAndEnter", { text: "Fix line 2" });
      await until(() => !panel.isChatBusy(chat.id) && turn >= 2, 10000);
      await sleep(600);
      const verAfter = calcDoc.version;
      infoToasts.length = 0;
      await probe("typeAndEnter", { text: "Now verify line 2" });
      await until(() => !panel.isChatBusy(chat.id) && turn >= 3, 10000);
      const stBelow = await probe("state");
      check("Item 2A: real sidebar first Enter succeeds after edit_file below caret",
        verAfter > verBefore && turn === 3 && stBelow.inputValue === "" && infoToasts.length === 0,
        { verBefore, verAfter, turn, inputValue: stBelow.inputValue, toasts: infoToasts });

      // Edit above caret (caret at line 4, edit line 2) -> first Enter also succeeds.
      calcEd.selection = new vscode.Selection(4, 0, 4, 0);
      await sleep(80);
      turn = 0;
      replyPlan = async ({ onText }) => {
        turn++;
        if (turn === 1) {
          return {
            content: "Adjusting sum.",
            calls: [{ id: "e2", name: "edit_file", arguments: JSON.stringify({ path: "calc.ts", old_text: "let sum = 0;", new_text: "let sum = 1;" }) }],
            finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 15 }, credits: null, ms: 15,
          };
        }
        onText("Adjusted.");
        return { content: "Adjusted.", calls: [], finishReason: "stop", usage: { prompt_tokens: 60, completion_tokens: 6 }, credits: null, ms: 15 };
      };
      await probe("typeAndEnter", { text: "Set sum to 1" });
      await until(() => !panel.isChatBusy(chat.id) && turn >= 2, 10000);
      await sleep(300);
      infoToasts.length = 0;
      await probe("typeAndEnter", { text: "Check sum now" });
      await until(() => !panel.isChatBusy(chat.id) && turn >= 3, 10000);
      const stAbove = await probe("state");
      check("Item 2B: real sidebar first Enter succeeds after edit_file above caret",
        turn === 3 && stAbove.inputValue === "" && infoToasts.length === 0,
        { turn, inputValue: stAbove.inputValue, toasts: infoToasts });

      // Contrasting control: switching active editor to clean.ts with stale editorVersion still rejects.
      const cleanDoc = await vscode.workspace.openTextDocument(cleanUri);
      await vscode.window.showTextDocument(cleanDoc, { preview: false });
      await sleep(80);
      const fakeStale = { type: "send", text: "Stale file send", file: true, selection: false,
        chatId: chat.id, draftId: "stale-file-1", composer: panel.composerVersion(panel.settings()), editorVersion: "old-calc-ver" };
      const okStale = panel.checkComposer(fakeStale);
      check("Item 2C control: stale file-chip version after file switch is still rejected",
        okStale === false && fakeStale.refused === true);
    }

    // ------------------------------------------------------------------
    // 2. Item 4: Busy-run steer during active prose fade-in + contrasting genuine attachment change control
    // ------------------------------------------------------------------
    {
      const chat = Engine.newChat();
      chat.model = "model-a"; chat.title = "Busy Steer"; chat.titleSource = "user";
      panel.chat = chat; panel.post(); await sleep(80);
      const toolStarted = gate(), toolRelease = gate();
      const origRun = panel.tools.run.bind(panel.tools);
      panel.tools.run = async (name, args, ctx) => {
        if (name === "read_file" && args?.path === "clean.ts") {
          toolStarted.resolve();
          await toolRelease.promise;
          return { output: "1\texport const total: number = 4;", summary: "Read clean.ts · 1 line" };
        }
        return origRun(name, args, ctx);
      };
      let reqN = 0;
      let sawSteerText = false;
      replyPlan = async ({ onText, messages }) => {
        reqN++;
        if (reqN === 1) {
          // Stream enough words that reveal.timer stays active when tool starts!
          const prose = "Let me carefully inspect clean.ts and trace every single detail across the module before confirming the result for you now. ";
          onText(prose);
          await sleep(10);
          return {
            content: prose,
            calls: [{ id: "r1", name: "read_file", arguments: JSON.stringify({ path: "clean.ts" }) }],
            finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 30 }, credits: null, ms: 20,
          };
        }
        sawSteerText = JSON.stringify(messages).includes("Also check edge cases");
        onText("Checked edge cases too.");
        return { content: "Checked edge cases too.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 10 }, credits: null, ms: 20 };
      };
      try {
        infoToasts.length = 0;
        await probe("typeAndEnter", { text: "Inspect clean.ts" });
        await toolStarted.promise;
        // Tool just started while prose fade-in is active: steer immediately!
        await probe("typeAndEnter", { text: "Also check edge cases" });
        const steered = await until(async () => {
          const run = panel.runs.get(chat.id);
          return run && run.engine.steers.some(s => s.text.includes("Also check edge cases"));
        }, 4000, 20);

        // Contrasting control: inject a genuine new attachment while busy -> stale composer rejects and preserves draft!
        const staleComposer = panel.composerVersion(panel.settings());
        panel.attachments.push({ id: "auto-err", kind: "paste", name: "Terminal", lines: 2, text: "exit 1" });
        const staleMsg = { type: "send", text: "Should bounce", chatId: chat.id, draftId: "steer-bounce", composer: staleComposer };
        const bounced = panel.checkComposer(staleMsg) === false;
        panel.attachments = [];

        toolRelease.resolve();
        await until(() => !panel.isChatBusy(chat.id) && reqN >= 2, 10000);
        check("Item 4: mid-turn steer succeeds during prose fade-in + tool start, while genuine attachment change rejects",
          !!steered && sawSteerText && bounced && infoToasts.filter(t => /changed\. Check the draft/.test(t)).length === 1,
          { steered: !!steered, sawSteerText, bounced, toasts: infoToasts });
      } finally {
        toolRelease.resolve();
        panel.tools.run = origRun;
      }
    }

    // ------------------------------------------------------------------
    // 3. Items 7 & 10: Clean vs unsaved Settings/Projects overlays + invalid/valid Done validation
    // ------------------------------------------------------------------
    {
      const calcDoc2 = await vscode.workspace.openTextDocument(calcUri);
      const ed = await vscode.window.showTextDocument(calcDoc2, { preview: false });
      ed.selection = new vscode.Selection(0, 0, 1, 10);
      let explainRuns = 0;
      replyPlan = async ({ onText }) => {
        explainRuns++;
        onText("Explained selection.");
        return { content: "Explained selection.", calls: [], finishReason: "stop", usage: { prompt_tokens: 40, completion_tokens: 5 }, credits: null, ms: 15 };
      };

      // Clean Settings + Explain -> Settings closes, composer visible, turn runs visibly.
      await panel.settingsScreen.open("connection");
      await sleep(80);
      await panel.fromEditor("explain");
      await until(() => !panel.isChatBusy(panel.chat.id) && explainRuns === 1, 8000);
      const afterCleanSettings = await probe("state");
      check("Item 7A: Explain closes clean Settings and shows chat",
        !afterCleanSettings.inSettings && afterCleanSettings.composerDisplay !== "none" && explainRuns === 1,
        { inSettings: afterCleanSettings.inSettings, composerDisplay: afterCleanSettings.composerDisplay, explainRuns });

      // Clean Projects + Explain -> Projects closes, composer visible, turn runs visibly.
      panel.openProjects();
      await sleep(80);
      await panel.fromEditor("explain");
      await until(() => !panel.isChatBusy(panel.chat.id) && explainRuns === 2, 8000);
      const afterCleanProjects = await probe("state");
      check("Item 7B: Explain closes clean Projects and shows chat",
        !afterCleanProjects.inProjects && afterCleanProjects.composerDisplay !== "none" && explainRuns === 2,
        { inProjects: afterCleanProjects.inProjects, composerDisplay: afterCleanProjects.composerDisplay, explainRuns });

      // Settings with New skill form open + Explain -> preserves form, NO hidden turn!
      await panel.settingsScreen.open("skills");
      await panel.settingsScreen.handle({ action: "newSkill" });
      await sleep(80);
      await panel.fromEditor("explain");
      await sleep(80);
      const blockedSkill = await probe("state");
      check("Item 7C: Settings New skill form blocks hidden Explain and preserves form",
        blockedSkill.inSettings && blockedSkill.hasSkillForm && explainRuns === 2,
        { inSettings: blockedSkill.inSettings, hasSkillForm: blockedSkill.hasSkillForm, explainRuns });
      panel.settingsScreen.close();

      // Item 10 + Item 18: Settings -> Advanced Scratch controls + invalid Done + valid Done.
      await panel.settingsScreen.open("advanced");
      await sleep(100);
      const sInit = await probe("scratchInfo");
      // Set valid local scratch path -> Reset to default appears live without leaving tab!
      const validScratch = path.join(T, "local-scratch");
      await panel.settingsScreen.handle({ action: "set", field: "scratchFolder", value: validScratch });
      await sleep(100);
      const sSet = await probe("scratchInfo");
      // Now type invalid UNC path and click Done immediately -> Settings stays open with field + red error!
      await probe("setFieldAndDone", { selector: "#sf-scratchFolder", value: "\\\\server\\share\\bad" });
      await sleep(150);
      const afterBadDone = await probe("state");
      await saveShot("settings-advanced-380.png", { width: 380, height: 560 });
      await saveShot("settings-scratch-380.png", { width: 380, height: 560, scrollTo: "#sf-scratchFolder" });

      // Second Done click closes Settings cleanly; then reopen, clear scratch -> Reset to default disappears live!
      await probe("click", { selector: "#btn-done" });
      await sleep(80);
      const afterSecondDone = await probe("state");
      await panel.settingsScreen.open("advanced");
      await sleep(80);
      await probe("click", { selector: '[data-sact="clearScratchFolder"]' });
      await until(async () => !(await probe("scratchInfo")).hasReset, 3000, 40);
      const sCleared = await probe("scratchInfo");

      // An error already shown after Enter survives a form rebuild on its own tab. One deliberate Done leaves.
      await probe("setFieldAndEnter", { selector: "#sf-scratchFolder", value: "relative/bad" });
      await until(async () => (await probe("state", { paint: true })).settingsNotice.includes("local full path"), 3000, 40);
      await probe("click", { selector: "#stab-connection" });
      const otherTab = await probe("state");
      await probe("click", { selector: "#stab-advanced" });
      const restored = await probe("state");
      await probe("click", { selector: "#btn-done" });
      await until(async () => !(await probe("state")).inSettings, 3000, 40);
      check("Item 10: Enter rejection survives a tab change and one deliberate Done discards it",
        !otherTab.settingsNotice && restored.scratchValue === "relative/bad" && restored.settingsNotice.includes("local full path")
        && !(await probe("state")).inSettings && !own.workspace.getConfiguration("solder").get("scratchFolder"));
      await panel.settingsScreen.open("advanced");
      await until(async () => (await probe("state")).scratchValue === "", 3000, 40);

      // Switch tabs before the host can reply. Receiving the error on Connection must not count as showing it.
      await probe("setFieldAndEnter", { selector: "#sf-maxRounds", value: "-1", tab: "connection" });
      await until(() => !!panel.settingsScreen.view?.rejected.maxRounds, 3000, 40);
      const hidden = await probe("state", { paint: true });
      await probe("click", { selector: "#btn-done" });
      await until(async () => (await probe("state")).rounds === "-1", 3000, 40);
      const revealed = await probe("state", { paint: true });
      check("Item 10: Done reveals a previously hidden rejection on its own tab",
        hidden.rounds === null && !hidden.settingsNotice && revealed.rounds === "-1" && revealed.settingsNotice.includes("Max rounds"));
      await probe("setFieldAndEnter", { selector: "#sf-maxRounds", value: "0" });
      await until(async () => !(await probe("state")).settingsNotice, 3000, 40);

      // Valid scratch value + immediate Done -> saves and closes Settings cleanly.
      await probe("setFieldAndDone", { selector: "#sf-scratchFolder", value: validScratch });
      await until(async () => !(await probe("state")).inSettings, 5000, 40);
      const afterGoodDone = await probe("state");

      const savedScratch = own.workspace.getConfiguration("solder").get("scratchFolder");
      check("Item 10: invalid Scratch + Done keeps Settings open with invalid value and red error; valid + Done saves and closes",
        afterBadDone.inSettings && afterBadDone.settingsNoticeKind.includes("bad") && afterBadDone.scratchValue === "\\\\server\\share\\bad"
        && !afterSecondDone.inSettings && !afterGoodDone.inSettings && savedScratch === validScratch,
        { bad: { open: afterBadDone.inSettings, kind: afterBadDone.settingsNoticeKind, val: afterBadDone.scratchValue },
          secondOpen: afterSecondDone.inSettings, goodOpen: afterGoodDone.inSettings, saved: savedScratch });

      check("Item 18: Scratch controls use link-button in actions-row with gap and toggle Reset to default live in place",
        !sInit.hasReset && sInit.browseClass === "link-button" && sInit.parentClass === "actions-row"
        && sSet.hasReset && sSet.resetClass === "link-button" && sSet.gap > 0
        && !sCleared.hasReset,
        { sInit, sSet, sCleared });
      await cfg.update("scratchFolder", "", own.ConfigurationTarget.Global);
    }

    // ------------------------------------------------------------------
    // 4. Items 19 & 20: Banner Dismiss + unread dot, Guided Setup copy, attachment-only Send
    // ------------------------------------------------------------------
    {
      const chatA = Engine.newChat(); chatA.title = "Background Job"; chatA.model = "model-a"; chatA.titleSource = "user";
      const chatB = Engine.newChat(); chatB.title = "Active Chat"; chatB.model = "model-a"; chatB.titleSource = "user";
      chatB.messages.push(
        { role: "user", content: "Show a PowerShell snippet", meta: { typed: "Show a PowerShell snippet" } },
        { role: "assistant", content: "Here is a command:\n\n```powershell\nGet-ChildItem -Path src\n```" },
      );
      panel.chat = chatB;
      panel.awayDone = [{ id: chatA.id, title: chatA.title }];
      panel.unreadChats.set(chatA.id, "done");
      panel.post();
      await sleep(100);
      const beforeDismiss = await probe("state");

      // Capture normal 380px screenshot with code block (Copied state) + finished-chat banner + composer!
      await saveShot("chat-normal-380.png", { width: 380, height: 520, clickCopy: true });

      await probe("click", { selector: "[data-dismiss-away]" });
      await sleep(80);
      const afterDismiss = await probe("state");
      check("Item 19: Dismiss clears finished-chat banner without switching chats and preserves unread marker",
        !beforeDismiss.bannerHidden && beforeDismiss.bannerBtns.some(b => b.dismiss === chatA.id)
        && afterDismiss.bannerHidden && panel.chat.id === chatB.id && panel.unreadChats.get(chatA.id) === "done",
        { beforeBtns: beforeDismiss.bannerBtns, afterHidden: afterDismiss.bannerHidden, unread: panel.unreadChats.get(chatA.id) });

      // Item 20: Attachment-only Send state + Guided Setup copy.
      panel.attachments = [{ id: "att-only", kind: "paste", name: "Pasted", lines: 2, text: "line 1\nline 2" }];
      panel.post();
      await sleep(80);
      const withAtt = await probe("state");
      panel.attachments = [];
      panel.post();
      await sleep(80);
      const withoutAtt = await probe("state");
      check("Item 20A: attachment-only Send removes .idle and restores .idle when removed",
        withAtt.sendIdle === false && withoutAtt.sendIdle === true,
        { withAttIdle: withAtt.sendIdle, withoutAttIdle: withoutAtt.sendIdle });

      panel.setup.view = {
        step: "model", steps: ["endpoint", "key", "model", "done"], busy: false, error: "",
        endpoint: "http://127.0.0.1:9/v1/chat/completions", hasKey: true,
        models: [{ id: "model-a", name: "model-a", assist: false }, { id: "model-assist", name: "Model Assist", assist: true }],
        model: "model-a", docs: [], rules: "", skills: 0, readOnly: true, maxRounds: 0, assistMaxRounds: 60,
      };
      panel.post();
      await sleep(80);
      const setupModel = await probe("state");
      panel.setup.view = { ...panel.setup.view, step: "done" };
      panel.post();
      await sleep(80);
      const setupDone = await probe("state");
      panel.setup.view = null;
      panel.post();
      await sleep(80);
      check("Item 20B: Guided Setup shows unlimited default limit and Settings -> Skills",
        setupModel.transcriptText.includes("Unlimited steps by default") && !setupModel.transcriptText.includes("30 steps a message")
        && setupDone.transcriptText.includes("Settings → Skills.") && !setupDone.transcriptText.includes("Your skills"),
        { modelOk: setupModel.transcriptText.includes("Unlimited steps by default"), doneOk: setupDone.transcriptText.includes("Settings → Skills.") });
    }

    // ------------------------------------------------------------------
    // 5. Item 11: Real Chromium layout collision checks across narrow & wide widths + screenshots
    // ------------------------------------------------------------------
    {
      const chat = panel.chat;
      chat.model = "model-long-preview-20250514";
      chat.effort = "medium";
      panel.post();
      await sleep(80);

      const layoutIssues = [];
      for (const width of [260, 300, 340, 380, 480]) {
        const m = await probe("measureComposer", { width });
        if (m.modelEffortOverlap > 0) layoutIssues.push(`w=${width} model/effort overlap ${m.modelEffortOverlap}`);
        if (!m.sendInBox) layoutIssues.push(`w=${width} send overflow`);
        if (m.attachWidths.some(w => w < 25)) layoutIssues.push(`w=${width} crushed attach ${m.attachWidths}`);
        if (m.rowOverflow) layoutIssues.push(`w=${width} row horizontal overflow`);
      }
      // Effort menu open at 260px and 380px
      const effortNarrow = await probe("measureComposer", { width: 260, openMenu: "#effort-button" });
      if (!effortNarrow.effortMenuRect || effortNarrow.effortMenuRect.right > 260) layoutIssues.push("effort menu overflow at 260");
      // Model menu open at 480px (must not be trapped at 215px) and 260px (must fit viewport)
      const modelWide = await probe("measureComposer", { width: 480, openMenu: "#model-button" });
      const modelNarrow = await probe("measureComposer", { width: 260, openMenu: "#model-button" });
      if (!modelWide.modelMenuRect || modelWide.modelMenuRect.width < 225) layoutIssues.push(`wide model menu trapped at ${modelWide.modelMenuRect?.width}`);
      if (!modelNarrow.modelMenuRect || modelNarrow.modelMenuRect.right > 260) layoutIssues.push("narrow model menu overflow at 260");

      // Busy + steering (#send + #stop both visible) at 260px and 300px
      const holdBusy = gate();
      replyPlan = async ({ signal }) => {
        await Promise.race([holdBusy.promise, new Promise((_, rej) => signal?.addEventListener("abort", () => rej(new Error("abort")), { once: true }))]);
        return { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 40, completion_tokens: 4 }, credits: null, ms: 20 };
      };
      const run = panel.beginRun(chat);
      const runP = panel.executeRun(run, () => run.engine.ask(chat, "Hold busy", {}));
      await sleep(80);
      await probe("typeAndEnter", { text: "" }); // ensure focus
      panel.attachments = [{ id: "busy-att", kind: "paste", name: "Pasted", lines: 1, text: "hi" }];
      panel.post();
      await sleep(80);
      const busy260 = await probe("measureComposer", { width: 260 });
      const busy300 = await probe("measureComposer", { width: 300 });
      if (busy260.modelEffortOverlap > 0 || !busy260.sendInBox || !busy260.stopInBox) layoutIssues.push("busy260 collision/overflow");
      if (busy300.modelEffortOverlap > 0 || !busy300.sendInBox || !busy300.stopInBox) layoutIssues.push("busy300 collision/overflow");

      // Capture narrow 260px screenshots (busy steering + open effort menu)!
      await saveShot("chat-narrow-260-busy.png", { width: 260, height: 500 });
      await saveShot("chat-narrow-260-effort-menu.png", { width: 260, height: 500, openMenu: "#effort-button" });

      panel.attachments = [];
      holdBusy.resolve();
      await runP;
      await sleep(80);

      // Code-block buttons before & after clicking Copy -> "Copied" at 260, 300, 360px
      for (const width of [260, 300, 360]) {
        const c = await probe("measureCode", { width });
        if (!c.found) layoutIssues.push(`code block missing at ${width}`);
        else {
          if (c.before.pasteSaveOverlap > 0 || c.before.saveCopyOverlap > 0) layoutIssues.push(`w=${width} code overlap before`);
          if (c.after.pasteSaveOverlap > 0 || c.after.saveCopyOverlap > 0 || c.after.copyText !== "Copied") {
            layoutIssues.push(`w=${width} code overlap after (${JSON.stringify(c.after)})`);
          }
        }
      }

      check("Item 11: zero composer/menu/code-button collisions across 260-480px (idle, busy+steer, menus, Copied)",
        layoutIssues.length === 0,
        { issues: layoutIssues, wideMenuW: modelWide.modelMenuRect?.width, busy260SendInBox: busy260.sendInBox, busy260StopInBox: busy260.stopInBox });
    }
  } finally {
    SolderPanel.prototype.resolveWebviewView = origResolve;
    SolderPanel.prototype.html = origProtoHtml;
    SolderPanel.prototype.receiveMessage = origProtoReceive;
    own.window.showInformationMessage = origInfo;
    own.window.showWarningMessage = origWarn;
    await cfg.update("readOnly", prevReadOnly, own.ConfigurationTarget.Global);
    await cfg.update("model", prevModel, own.ConfigurationTarget.Global);
    await cfg.update("endpoint", prevEndpoint, own.ConfigurationTarget.Global);
    await cfg.update("scratchFolder", prevScratch, own.ConfigurationTarget.Global);
  }
}
