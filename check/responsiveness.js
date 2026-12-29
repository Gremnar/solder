// @ts-nocheck
"use strict";
// Real-webview panel responsiveness regression check & optional benchmark inside an isolated VS Code.
// Run via: node check/run.js responsiveness
// Optional env vars:
//   SOLDER_BENCH=1             Also run controlled timing benchmarks (including 18 s idle) to SOLDER_BENCH_OUT.
//   SOLDER_BENCH_TARGET=<dir>  Load SolderPanel + media/ from an archive (e.g. 0.11.2 / 0.12.0 in TEMP) for comparison.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

let REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(os.tmpdir(), "solder-check");
const LOG = path.join(T, "responsiveness.log");
const BENCH = process.env.SOLDER_BENCH === "1";
const TARGET = process.env.SOLDER_BENCH_TARGET ? path.resolve(process.env.SOLDER_BENCH_TARGET) : "";
const BENCH_OUT = process.env.SOLDER_BENCH_OUT || "";
const EVIDENCE_DIR = process.env.SOLDER_BATCH_EVIDENCE_DIR ? path.resolve(process.env.SOLDER_BATCH_EVIDENCE_DIR) : "";
const BATCH_ONLY = process.env.SOLDER_BATCH_ONLY === "1";

const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gate = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

async function until(fn, ms = 15000, step = 25) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await sleep(step);
  }
  return fn();
}

/** Probe injected into the real Chromium webview (after panel.js) for DOM, viewport/opacity, and rAF checks. */
function webviewProbeScript(cssText = "") {
  const cssLiteral = JSON.stringify(cssText || "");
  return `
(function() {
  const api = window.__probeApi;
  if (!api) return;
  const CSS_TEXT = ${cssLiteral};
  const transcript = document.getElementById("transcript");
  const input = document.getElementById("input");
  const sendBtn = document.getElementById("send");
  let activeTrace = null;

  async function renderShot(width, height) {
    const prevW = document.body.style.width;
    const prevH = document.body.style.height;
    document.body.style.width = width + "px";
    document.body.style.height = height + "px";
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const clone = document.documentElement.cloneNode(true);
    for (const s of clone.querySelectorAll("script, link[rel=stylesheet], meta[http-equiv=Content-Security-Policy]")) s.remove();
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
      "html,body{width:" + width + "px!important;height:" + height + "px!important;margin:0;overflow:hidden}";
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

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    const t = transcript.getBoundingClientRect();
    return r.height > 0 && r.width > 0 && r.bottom > t.top && r.top < t.bottom;
  }

  function visibleStatus() {
    const status = document.getElementById("status");
    if (status && status.offsetParent !== null) {
      const op = parseFloat(getComputedStyle(status).opacity || "1");
      if (op > 0.05) {
        return {
          id: "status",
          what: (status.querySelector(".what")?.textContent || "").trim(),
          clock: (status.querySelector(".clock")?.textContent || "").trim(),
          visible: true,
          opacity: op,
          inView: inViewport(status),
        };
      }
    }
    const after = document.getElementById("after-live");
    if (after && after.offsetParent !== null) {
      const op = parseFloat(getComputedStyle(after).opacity || "0");
      const waiting = after.classList.contains("waiting");
      if (!waiting && op > 0.05) {
        return {
          id: "after-live",
          what: (after.querySelector(".what")?.textContent || "").trim(),
          clock: (after.querySelector(".clock")?.textContent || "").trim(),
          visible: true,
          waiting,
          opacity: op,
          inView: inViewport(after),
        };
      }
    }
    const sending = transcript.querySelector(".user.sending");
    if (sending && sending.offsetParent !== null) {
      return {
        id: "sending",
        what: "Sending…",
        clock: (sending.querySelector(".clock")?.textContent || "").trim(),
        visible: true,
        opacity: parseFloat(getComputedStyle(sending).opacity || "1"),
        inView: inViewport(sending),
      };
    }
    return null;
  }

  function visibleAnswers(needle) {
    const out = [];
    for (const el of transcript.querySelectorAll(".answer")) {
      const text = (el.textContent || "").trim();
      if (needle && !text.includes(needle)) continue;
      const op = parseFloat(getComputedStyle(el).opacity || "1");
      if (el.offsetParent !== null && op > 0.05) {
        out.push({ id: el.id || "", isLive: el.id === "live", inView: inViewport(el), opacity: op, text: text.slice(0, 80) });
      }
    }
    return out;
  }

  function hasUserText(needle) {
    const matches = [...transcript.querySelectorAll(".user")].filter(n => (n.textContent || "").includes(needle));
    if (!matches.length) return { found: false, pending: false, queued: false, count: 0 };
    const last = matches[matches.length - 1];
    return {
      found: true,
      pending: last.classList.contains("sending") || last.hasAttribute("data-pending-send"),
      queued: last.classList.contains("queued"),
      count: matches.length,
    };
  }

  function sampleTrace() {
    const tr = activeTrace;
    if (!tr) return;
    const now = Date.now();
    const u = tr.userNeedle ? hasUserText(tr.userNeedle) : { found: false, count: 0 };
    if (u.found && !tr.outgoingDomAt) {
      tr.outgoingDomAt = now;
      tr.outgoingWasPending = u.pending;
      requestAnimationFrame(() => { if (activeTrace === tr && !tr.outgoingRafAt) tr.outgoingRafAt = Date.now(); });
    }
    if (u.found && !u.pending && !tr.outgoingInMemAt) {
      tr.outgoingInMemAt = now;
      requestAnimationFrame(() => { if (activeTrace === tr && !tr.outgoingInMemRafAt) tr.outgoingInMemRafAt = Date.now(); });
    }
    if (u.count > tr.maxUserDuplicates) tr.maxUserDuplicates = u.count;

    const st = visibleStatus();
    if (st && st.visible && st.clock && !tr.timerFirstVisibleAt) {
      tr.timerFirstVisibleAt = now;
      tr.timerFirstValue = st.clock;
      tr.timerFirstStatus = st.what;
      tr.timerFirstId = st.id;
    }
    if (st && st.visible && st.clock) {
      const prev = tr.timerSamples[tr.timerSamples.length - 1];
      if (!prev || prev.clock !== st.clock || prev.id !== st.id) {
        tr.timerSamples.push({ at: now - tr.inputAt, clock: st.clock, what: st.what, id: st.id });
      }
    }
    if (tr.answerNeedle) {
      const ans = visibleAnswers(tr.answerNeedle);
      if (ans.length > tr.maxVisibleAnswers) tr.maxVisibleAnswers = ans.length;
      if (ans.some(a => a.isLive) && ans.some(a => !a.isLive)) tr.sawDuplicateLiveAndAnswer = true;
    }

    const busyBody = document.body.classList.contains("busy");
    const hasVisibleWorkStatus = !!(st && st.visible && st.id !== "sending");
    // Only evaluate completion clearing after true host stream return (never on an open-stream pause).
    if (tr.streamReturnedAt) {
      if (!hasVisibleWorkStatus && !tr.workStatusClearedAt) {
        tr.workStatusClearedAt = now;
        requestAnimationFrame(() => { if (activeTrace === tr && !tr.workStatusClearedRafAt) tr.workStatusClearedRafAt = Date.now(); });
      } else if (tr.workStatusClearedAt && hasVisibleWorkStatus) {
        tr.workStatusReappeared = true;
        tr.reappearedStatus = { at: now - tr.inputAt, status: st };
      }
      if (!busyBody && !hasVisibleWorkStatus && !tr.idleAt) {
        tr.idleAt = now;
        requestAnimationFrame(() => { if (activeTrace === tr && !tr.idleRafAt) tr.idleRafAt = Date.now(); });
      }
    }
    if (tr.typingActive && hasVisibleWorkStatus) {
      tr.workStatusSeenDuringTyping = true;
      tr.lastWorkStatusDuringTyping = { at: now - tr.inputAt, busyBody, status: st };
    }
    if (tr.typingActive && busyBody) tr.busyBodySeenDuringTyping = true;
  }

  const mo = new MutationObserver(() => sampleTrace());
  mo.observe(transcript, { childList: true, subtree: true, characterData: true, attributes: true });
  mo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  setInterval(() => { if (activeTrace) sampleTrace(); }, 40);

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m) return;
    if (activeTrace && m.type === "state") {
      const now = Date.now();
      const items = m.chat?.items;
      if (Array.isArray(items) && activeTrace.userNeedle && !activeTrace.userStateDeliveredAt) {
        if (items.some(it => it.kind === "user" && String(it.text || "").includes(activeTrace.userNeedle))) {
          activeTrace.userStateDeliveredAt = now;
        }
      }
    }
    if (m.type !== "__probeCmd") return;
    const { id, cmd } = m;
    const reply = (payload) => api.postMessage({ type: "__probeRes", id, ...payload });
    if (cmd === "memoryTab") {
      if (m.width !== undefined) document.body.style.width = m.width ? m.width + "px" : "";
      if (m.click) document.querySelector(m.click)?.click();
      if (m.key) document.querySelector(".stab.on")?.dispatchEvent(new KeyboardEvent("keydown", { key: m.key, bubbles: true }));
      const tabs = [...document.querySelectorAll(".stab")];
      reply({ selected: document.querySelector(".stab.on")?.id, focus: document.activeElement.id,
        fits: tabs.length === 6 && tabs.every(t => t.offsetWidth && t.getBoundingClientRect().right <= document.body.clientWidth)
          && transcript.scrollWidth <= transcript.clientWidth,
        mode: document.getElementById("btn-memory")?.dataset.mode, activity: document.getElementById("memory-flash")?.textContent,
        entry: document.querySelector(".memory-text")?.textContent });
    } else if (cmd === "ping") {
      reply({ ok: true, busy: document.body.classList.contains("busy"), inputValue: input.value });
    } else if (cmd === "startTrace") {
      activeTrace = {
        userNeedle: m.userNeedle || "",
        answerNeedle: m.answerNeedle || "",
        inputAt: 0,
        streamReturnedAt: 0,
        outgoingDomAt: 0,
        outgoingRafAt: 0,
        outgoingWasPending: false,
        outgoingInMemAt: 0,
        outgoingInMemRafAt: 0,
        maxUserDuplicates: 0,
        maxVisibleAnswers: 0,
        sawDuplicateLiveAndAnswer: false,
        userStateDeliveredAt: 0,
        timerFirstVisibleAt: 0,
        timerFirstValue: "",
        timerFirstStatus: "",
        timerFirstId: "",
        timerSamples: [],
        workStatusClearedAt: 0,
        workStatusClearedRafAt: 0,
        workStatusReappeared: false,
        reappearedStatus: null,
        idleAt: 0,
        idleRafAt: 0,
        typingActive: false,
        workStatusSeenDuringTyping: false,
        lastWorkStatusDuringTyping: null,
        busyBodySeenDuringTyping: false,
        typingKeyLags: [],
        typingFinalValue: "",
        typingFocusKept: false,
      };
      reply({ ok: true });
    } else if (cmd === "markStreamReturned") {
      if (activeTrace && !activeTrace.streamReturnedAt) activeTrace.streamReturnedAt = m.at || Date.now();
      sampleTrace();
      reply({ ok: true });
    } else if (cmd === "setInput") {
      input.focus();
      input.value = m.text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      reply({ ok: true });
    } else if (cmd === "triggerSend") {
      input.focus();
      const now = Date.now();
      if (activeTrace) activeTrace.inputAt = now;
      if (m.via === "button") sendBtn.click();
      else input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      sampleTrace();
      reply({ ok: true, inputAt: now, boxAfterSend: input.value });
    } else if (cmd === "doubleEnter") {
      input.focus();
      input.value = m.text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const now = Date.now();
      if (activeTrace) activeTrace.inputAt = now;
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      sampleTrace();
      reply({ ok: true, inputAt: now });
    } else if (cmd === "typeFollowUp") {
      const text = m.text || "next prompt";
      const stepMs = m.stepMs || 30;
      if (activeTrace) activeTrace.typingActive = true;
      input.focus();
      let idx = 0;
      let expected = performance.now();
      function nextChar() {
        if (idx >= text.length) {
          if (activeTrace) {
            activeTrace.typingActive = false;
            activeTrace.typingFinalValue = input.value;
            activeTrace.typingFocusKept = document.activeElement === input;
          }
          sampleTrace();
          reply({ ok: true, value: input.value, focused: document.activeElement === input, statusNow: visibleStatus() });
          return;
        }
        const now = performance.now();
        if (idx > 0 && activeTrace) activeTrace.typingKeyLags.push(Math.max(0, Math.round(now - expected)));
        input.value += text[idx++];
        input.dispatchEvent(new Event("input", { bubbles: true }));
        sampleTrace();
        expected = performance.now() + stepMs;
        setTimeout(nextChar, stepMs);
      }
      nextChar();
    } else if (cmd === "snapshot") {
      // Double-rAF when requested so layout + style settlement is inspected cleanly.
      const capture = () => {
        sampleTrace();
        const users = [...transcript.querySelectorAll(".user")].map(el => ({
          text: (el.textContent || "").trim().slice(0, 80),
          pending: el.classList.contains("sending") || el.hasAttribute("data-pending-send"),
          queued: el.classList.contains("queued"),
        }));
        const steps = [...transcript.querySelectorAll(".step")].map(el => ({
          id: (el.dataset.enter || "").replace(/^i:/, ""),
          cls: el.className,
          running: el.classList.contains("running") || !!el.querySelector(".time[data-since]"),
          waiting: el.classList.contains("waiting"),
          ok: el.classList.contains("ok"),
          failed: el.classList.contains("failed"),
          neutral: el.classList.contains("neutral"),
          label: (el.querySelector(".label")?.textContent || "").trim(),
          time: el.querySelector(".time")?.textContent?.trim() || "",
          hasSince: !!el.querySelector(".time[data-since]"),
          hasSvgMark: !!el.querySelector(".mark svg"),
        }));
        const folds = [...transcript.querySelectorAll(".turn-fold")].map(el => ({
          open: el.classList.contains("open"),
          text: (el.querySelector(".fold-head")?.textContent || "").trim(),
        }));
        reply({
          ok: true,
          trace: activeTrace,
          status: visibleStatus(),
          busyBody: document.body.classList.contains("busy"),
          inputValue: input.value,
          focusedInput: document.activeElement === input,
          users,
          steps,
          folds,
          answers: visibleAnswers(m.answerNeedle || ""),
          hasLive: !!document.getElementById("live"),
        });
      };
      if (m.doubleRaf) requestAnimationFrame(() => requestAnimationFrame(capture));
      else capture();
    } else if (cmd === "shot") {
      renderShot(m.width || 420, m.height || 520).then(dataUrl => reply({ ok: true, dataUrl })).catch(err => reply({ ok: false, error: String(err) }));
    } else if (cmd === "clickFold") {
      const btn = transcript.querySelector(".fold-head");
      if (btn) btn.click();
      reply({ clicked: !!btn });
    } else if (cmd === "clearInput") {
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      reply({ ok: true });
    } else if (cmd === "clickStop") {
      document.getElementById("stop")?.click();
      reply({ ok: true });
    }
  });
})();
`;
}

function summarizeTrace(name, tr, host) {
  const diff = (t, base) => (typeof t === "number" && t > 0 && typeof base === "number" && base > 0 ? t - base : null);
  return {
    scenario: name,
    // DOM/rAF callbacks (not compositor or physical screen paint).
    inputToOutgoingDomMs: diff(tr.outgoingDomAt, tr.inputAt),
    inputToOutgoingRafMs: diff(tr.outgoingRafAt, tr.inputAt),
    outgoingWasPending: tr.outgoingWasPending,
    // In-memory state delivery vs durable disk save.
    inputToUserInMemoryDeliveredMs: diff(tr.userStateDeliveredAt, tr.inputAt),
    inputToHostUserDurableSaveMs: diff(host.userSavedAt, tr.inputAt),
    inputToTimerFirstVisibleMs: diff(tr.timerFirstVisibleAt, tr.inputAt),
    timerFirstValue: tr.timerFirstValue,
    timerFirstStatus: tr.timerFirstStatus,
    timerFirstId: tr.timerFirstId,
    timerSamples: tr.timerSamples,
    // True stream end (replyPlan returned) -> work status clear & full idle.
    streamReturnedToWorkStatusClearedRafMs: diff(tr.workStatusClearedRafAt, host.streamReturnedAt),
    streamReturnedToIdleRafMs: diff(tr.idleRafAt, host.streamReturnedAt),
    hostDoneToBusyFalseMs: diff(host.busyFalseAt, host.doneAt),
    workStatusReappearedAfterStreamReturn: tr.workStatusReappeared,
    workStatusSeenDuringTyping: tr.workStatusSeenDuringTyping,
    busyBodySeenDuringTyping: tr.busyBodySeenDuringTyping,
    maxVisibleAnswers: tr.maxVisibleAnswers,
    sawDuplicateLiveAndAnswer: tr.sawDuplicateLiveAndAnswer,
    typingMaxLagMs: tr.typingKeyLags.length ? Math.max(...tr.typingKeyLags) : 0,
    typingFinalValue: tr.typingFinalValue,
    typingFocusKept: tr.typingFocusKept,
    maxUserDuplicates: tr.maxUserDuplicates,
  };
}

exports.run = async function () {
  fs.writeFileSync(LOG, `=== responsiveness ${new Date().toISOString()} target=${TARGET || "repo"}\n`);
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
  const root = TARGET || REPO;
  const { SolderPanel } = require(path.join(root, "src", "panel.js"));
  const { Engine } = require(path.join(root, "src", "engine.js"));
  const own = require("node:module").createRequire(path.join(root, "src", "panel.js"))("vscode");

  const gs = path.join(T, "gs-resp-" + Date.now().toString(36));
  fs.mkdirSync(gs, { recursive: true });
  const cfg = own.workspace.getConfiguration("solder");
  const prevReadOnly = cfg.inspect("readOnly")?.globalValue;
  const prevModel = cfg.inspect("model")?.globalValue;
  const prevEndpoint = cfg.inspect("endpoint")?.globalValue;
  const prevAutoMemory = cfg.inspect("automaticMemory")?.globalValue;
  await cfg.update("readOnly", false, own.ConfigurationTarget.Global);
  await cfg.update("endpoint", "http://127.0.0.1:9/v1/chat/completions", own.ConfigurationTarget.Global);
  await cfg.update("model", "model-a", own.ConfigurationTarget.Global);

  const quietInfo = own.window.showInformationMessage;
  const quietWarn = own.window.showWarningMessage;
  own.window.showInformationMessage = async () => undefined;
  own.window.showWarningMessage = async () => undefined;

  const panel = new SolderPanel({
    secrets: { get: async () => "", store: async () => {}, delete: async () => {} },
    globalState: { get: () => undefined, update: async () => {} },
    subscriptions: [],
    extension: ext,
    globalStorageUri: vscode.Uri.file(gs),
    storageUri: undefined,
    extensionUri: vscode.Uri.file(root),
  }, { appendLine() {}, show() {} });
  panel.refreshModels = async () => {};
  panel.models = [
    { id: "model-a", name: "Model A" },
    { id: "model-assist", name: "Model Assist" },
  ];
  panel.chat.model = "model-a";
  panel.chat.titleSource = "user";

  let replyPlan = async ({ onText }) => {
    onText("Hello from Solder.");
    return { content: "Hello from Solder.", calls: [], finishReason: "stop", usage: { prompt_tokens: 100, completion_tokens: 10 }, credits: null, ms: 20 };
  };
  const fakeClient = { endpoint: "http://127.0.0.1:9/v1/chat/completions", reply: (req) => replyPlan(req) };
  panel.client = () => fakeClient;
  panel._client = fakeClient;

  let hostTrace = {};
  const origReceive = panel.receiveMessage.bind(panel);
  const origOnEvent = panel.onEvent.bind(panel);
  const origSave = panel.store.save.bind(panel.store);
  let injectedSaveDelayMs = 0;
  let injectedPreflightDelayMs = 0;
  let finalSaveGate = null;
  let rejectNextSend = false;

  let readyCount = 0;
  let probeSeq = 0;
  const probeWaiters = new Map();

  panel.receiveMessage = async (view, msg) => {
    if (msg?.type === "__probeRes") {
      const resolve = probeWaiters.get(msg.id);
      if (resolve) { probeWaiters.delete(msg.id); resolve(msg); }
      return;
    }
    if (msg?.type === "ready") readyCount++;
    if (msg?.type === "send" || msg?.type === "command") {
      hostTrace.recvAt = Date.now();
      if (injectedPreflightDelayMs > 0) await sleep(injectedPreflightDelayMs);
      if (rejectNextSend) { rejectNextSend = false; msg = { ...msg, composer: "stale-composer-token" }; }
    }
    return origReceive(view, msg);
  };
  panel.onEvent = function (event, run) {
    if (event?.type === "done") hostTrace.doneAt = Date.now();
    if (event?.type === "busy" && !event.busy) hostTrace.busyFalseAt = Date.now();
    return origOnEvent(event, run);
  };
  panel.store.save = async function (chat, opts) {
    if (finalSaveGate && chat.messages.at(-1)?.role === "assistant") {
      const g = finalSaveGate;
      finalSaveGate = null;
      g.hit.resolve();
      await g.release.promise;
    }
    if (injectedSaveDelayMs > 0) await sleep(injectedSaveDelayMs);
    const r = await origSave(chat, opts);
    if (!hostTrace.userSavedAt && hostTrace.recvAt) hostTrace.userSavedAt = Date.now();
    return r;
  };

  const cssText = fs.readFileSync(path.join(root, "media", "panel.css"), "utf8");
  const origHtml = panel.html.bind(panel);
  panel.html = (webview, media) => {
    let html = origHtml(webview, media);
    const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(html)[1];
    const pre = `<script nonce="${nonce}">(function(){const r=window.acquireVsCodeApi;const a=r();window.__probeApi=a;window.acquireVsCodeApi=()=>({postMessage(m){return a.postMessage(m);},getState(){return a.getState();},setState(s){return a.setState(s);}});})();</script>`;
    const post = `<script nonce="${nonce}">${webviewProbeScript(cssText)}</script>`;
    html = html.replace('<script nonce="' + nonce + '" src="', pre + '<script nonce="' + nonce + '" src="');
    html = html.replace("</body>", post + "</body>");
    return html;
  };

  let tab = null;
  const mountTab = async () => {
    if (tab) tab.dispose();
    const before = readyCount;
    tab = vscode.window.createWebviewPanel("solder.resp", "Solder Responsiveness", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    panel.resolveWebviewView({
      webview: tab.webview,
      get visible() { return tab.visible; },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    });
    await until(() => readyCount > before, 15000);
    await probe("ping");
  };

  const probe = (cmd, extra = {}) => new Promise((resolve, reject) => {
    const id = ++probeSeq;
    const timer = setTimeout(() => { probeWaiters.delete(id); reject(new Error("probe timeout: " + cmd)); }, 15000);
    probeWaiters.set(id, (res) => { clearTimeout(timer); resolve(res); });
    tab.webview.postMessage({ type: "__probeCmd", id, cmd, ...extra });
  });

  const results = [];

  try {
    await mountTab();
    check("real panel webview mounted", true);

    async function runTimedTurn(name, {
      text, via = "enter", answerText, streamChunks, ttftMs = 40, chunkDelayMs = 15,
      saveDelayMs = 0, preflightDelayMs = 0, waitBeforeSendMs = 0, typeAfterReturn = false, assist = false,
    }) {
      if (assist) {
        await cfg.update("assistModels", ["model-assist"], own.ConfigurationTarget.Global);
        panel.chat.model = "model-assist";
      } else {
        await cfg.update("assistModels", [], own.ConfigurationTarget.Global);
        panel.chat.model = "model-a";
      }
      panel.post();
      await sleep(50);
      await probe("setInput", { text });
      await sleep(Math.max(100, waitBeforeSendMs));
      injectedSaveDelayMs = saveDelayMs;
      injectedPreflightDelayMs = preflightDelayMs;
      hostTrace = {};
      replyPlan = async ({ onText }) => {
        if (ttftMs > 0) await sleep(ttftMs);
        const chunks = streamChunks || [answerText];
        let full = "";
        for (const c of chunks) {
          onText(c);
          full += c;
          if (chunkDelayMs > 0) await sleep(chunkDelayMs);
        }
        hostTrace.streamReturnedAt = Date.now();
        setImmediate(() => void probe("markStreamReturned", { at: hostTrace.streamReturnedAt }).catch(() => {}));
        return { content: full, calls: [], finishReason: "stop", usage: { prompt_tokens: 120, completion_tokens: Math.ceil(full.length / 4) }, credits: null, ms: ttftMs + chunks.length * chunkDelayMs };
      };
      await probe("startTrace", { userNeedle: text, answerNeedle: answerText.slice(-18) });
      await probe("triggerSend", { via });
      if (typeAfterReturn) {
        await until(() => hostTrace.streamReturnedAt > 0, 12000, 20);
        await sleep(30);
        await probe("typeFollowUp", { text: "next prompt", stepMs: 30 });
      }
      await until(() => hostTrace.streamReturnedAt > 0 && !panel.isChatBusy(panel.chat.id), 15000, 30);
      await until(async () => { const s = await probe("snapshot"); return !s.busyBody; }, 5000, 30);
      await sleep(60);
      const finalSnap = await probe("snapshot", { doubleRaf: true });
      injectedSaveDelayMs = 0;
      injectedPreflightDelayMs = 0;
      const summary = summarizeTrace(name, finalSnap.trace, hostTrace);
      results.push(summary);
      if (BENCH) log("BENCH", JSON.stringify(summary));
      if (typeAfterReturn) await probe("clearInput");
      return summary;
    }

    // ---- Optional benchmark suite (SOLDER_BENCH=1)
    if (BENCH) {
      for (let i = 1; i <= 3; i++) {
        await runTimedTurn(`S1_short_${i === 2 ? "button" : "enter"}_${i}`, {
          text: `Short question ${i}`, via: i === 2 ? "button" : "enter",
          answerText: `Short answer number ${i} complete.`, streamChunks: [`Short answer `, `number ${i} `, `complete.`],
        });
      }
      const med = "Here is a detailed explanation of the issue. ".repeat(12) + "END_MED.";
      await runTimedTurn("S2_stream_typing", { text: "Explain change", answerText: med, streamChunks: med.match(/.{1,45}/g), typeAfterReturn: true });
      // Confirmed 18-second idle + injected 1200 ms save (reproduces baseline 0:18 vs fixed 0:01).
      await runTimedTurn("S3_18s_idle_injected_1200ms_save", {
        text: "After 18s idle", answerText: "Idle reply END_18S.", ttftMs: 1400, saveDelayMs: 1200, waitBeforeSendMs: 18000,
      });
      await runTimedTurn("S5_injected_600ms_fs_typing", {
        text: "Slow FS turn", answerText: "Slow FS reply END_FS.", streamChunks: ["Slow FS ", "reply ", "END_FS."], ttftMs: 1300, saveDelayMs: 600, typeAfterReturn: true,
      });
      await runTimedTurn("S5b_injected_1200ms_preflight", {
        text: "Slow preflight turn", answerText: "Preflight reply END_PRE.", streamChunks: ["Preflight ", "reply ", "END_PRE."], ttftMs: 1200, preflightDelayMs: 1200,
      });
      await runTimedTurn("S7_assist_lane", {
        text: "Assist question", answerText: "Assist answer END_ASSIST.", streamChunks: ["Assist ", "answer ", "END_ASSIST."], ttftMs: 1300, assist: true, typeAfterReturn: true,
      });
      if (BENCH_OUT) fs.writeFileSync(BENCH_OUT, JSON.stringify({ target: TARGET || "repo", results }, null, 2));
      if (TARGET) { check("archive benchmark completed", results.length === 8, results.length); return; }
    }

    // ---- Deterministic real-webview regression checks (no brittle ms ceilings or null-as-zero)

    const saveEvidence = async (name, payload) => {
      if (!EVIDENCE_DIR) return;
      fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
      fs.writeFileSync(path.join(EVIDENCE_DIR, name + ".json"), JSON.stringify(payload, null, 2));
      const shot = await probe("shot", { width: 440, height: 520 });
      if (shot?.ok && typeof shot.dataUrl === "string") {
        const b64 = shot.dataUrl.replace(/^data:image\/png;base64,/, "");
        fs.writeFileSync(path.join(EVIDENCE_DIR, name + ".png"), Buffer.from(b64, "base64"));
      }
    };

    // 10. Real-webview staggered batch progress (Tool lane: find_files + equal-name reads + error; parallel reads; Assist lane + Stop).
    {
      const wsDir = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || path.join(T, "ws");
      fs.mkdirSync(path.join(wsDir, "bp_a"), { recursive: true });
      fs.mkdirSync(path.join(wsDir, "bp_b"), { recursive: true });
      fs.writeFileSync(path.join(wsDir, "bp_slow.js"), "export const slow = 1;\n");
      fs.writeFileSync(path.join(wsDir, "bp_a", "index.js"), "export const a = 1;\n");
      fs.writeFileSync(path.join(wsDir, "bp_b", "index.js"), "export const b = 2;\n");

      const origToolsFor = panel.toolsFor.bind(panel);
      try {
        // 10a. Tool lane: find_files held slow while bp_a/index.js, bp_b/index.js and missing file finish out of order.
        {
          const chat = Engine.newChat();
          chat.model = "model-a"; chat.title = "Batch Tool"; chat.titleSource = "user";
          panel.chat = chat; panel.post(); await sleep(60);
          const findStarted = gate(), findRelease = gate();
          const aDelay = gate();
          let readsDone = 0;
          const child = origToolsFor(chat);
          const origRun = child.run.bind(child);
          child.run = async (name, args, ctx) => {
            if (name === "find_files") { findStarted.resolve(); await findRelease.promise; }
            if (name === "read_file" && args?.path === "bp_a/index.js") await aDelay.promise;
            const res = await origRun(name, args, ctx);
            if (name === "read_file") readsDone++;
            return res;
          };
          panel.toolsFor = () => child;
          let turn = 0;
          replyPlan = async ({ onText }) => {
            turn++;
            if (turn === 1) {
              return {
                content: "",
                calls: [
                  { id: "bt1", name: "find_files", arguments: JSON.stringify({ glob: "bp_**/*.js" }) },
                  { id: "bt2", name: "read_file", arguments: JSON.stringify({ path: "bp_a/index.js" }) },
                  { id: "bt3", name: "read_file", arguments: JSON.stringify({ path: "bp_b/index.js" }) },
                  { id: "bt4", name: "read_file", arguments: JSON.stringify({ path: "bp_missing.js" }) },
                ],
                finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 20 }, credits: null, ms: 20,
              };
            }
            onText("Batch tool finished END_BT.");
            return { content: "Batch tool finished END_BT.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 10 }, credits: null, ms: 20 };
          };
          try {
            await probe("setInput", { text: "Inspect bp files" });
            await sleep(40);
            await probe("triggerSend", { via: "enter" });
            await findStarted.promise;
            await until(() => readsDone >= 2, 5000, 20);
            await sleep(250);
            const mid1 = await probe("snapshot", { doubleRaf: true });
            await saveEvidence("tool-batch-mid1", { mid1, readsDone });
            aDelay.resolve();
            await until(() => readsDone >= 3, 5000, 20);
            await sleep(250);
            const mid2 = await probe("snapshot", { doubleRaf: true });
            await saveEvidence("tool-batch-mid2", { mid2, readsDone });
            findRelease.resolve();
            await until(() => !panel.isChatBusy(chat.id), 10000);
            await until(async () => !(await probe("snapshot")).busyBody, 5000, 30);
            await probe("clickFold");
            await sleep(80);
            const finalSnap = await probe("snapshot", { doubleRaf: true });
            await saveEvidence("tool-batch-final", { finalSnap });

            check("R10a Tool batch shows independent live checkmarks/error while slow find_files stays spinning",
              mid1.steps.length === 4 && mid1.steps[0].running && mid1.steps[1].running && mid1.steps[2].ok && mid1.steps[3].failed
              && mid2.steps[0].running && mid2.steps[1].ok && mid2.steps[2].ok && mid2.steps[3].failed
              && finalSnap.steps.length === 4 && finalSnap.steps[0].ok && finalSnap.steps[1].ok && finalSnap.steps[2].ok && finalSnap.steps[3].failed,
              { mid1: mid1.steps, mid2: mid2.steps, final: finalSnap.steps });
          } finally {
            aDelay.resolve();
            findRelease.resolve();
          }
        }

        // 10b. Tool lane: slow read_file held while fast equal-name read_file siblings finish (no subfolder AGENTS.md).
        {
          const chat = Engine.newChat();
          chat.model = "model-a"; chat.title = "Batch Reads"; chat.titleSource = "user";
          panel.chat = chat; panel.post(); await sleep(60);
          const slowHit = gate(), slowRelease = gate();
          const child = origToolsFor(chat);
          const origRead = child.readResolved.bind(child);
          child.readResolved = async (file, args, c, signal, bytes, ctx) => {
            if (file.shown === "bp_slow.js") { slowHit.resolve(); await slowRelease.promise; }
            return origRead(file, args, c, signal, bytes, ctx);
          };
          panel.toolsFor = () => child;
          let turn = 0;
          replyPlan = async ({ onText }) => {
            turn++;
            if (turn === 1) {
              return {
                content: "",
                calls: [
                  { id: "br1", name: "read_file", arguments: JSON.stringify({ path: "bp_slow.js" }) },
                  { id: "br2", name: "read_file", arguments: JSON.stringify({ path: "bp_a/index.js" }) },
                  { id: "br3", name: "read_file", arguments: JSON.stringify({ path: "bp_b/index.js" }) },
                ],
                finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 20 }, credits: null, ms: 20,
              };
            }
            onText("Parallel reads done END_BR.");
            return { content: "Parallel reads done END_BR.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 10 }, credits: null, ms: 20 };
          };
          try {
            await probe("setInput", { text: "Read three files" });
            await sleep(40);
            await probe("triggerSend", { via: "enter" });
            await slowHit.promise;
            await sleep(400);
            const midReads = await probe("snapshot", { doubleRaf: true });
            await saveEvidence("tool-reads-mid", { midReads });
            slowRelease.resolve();
            await until(() => !panel.isChatBusy(chat.id), 10000);
            await until(async () => !(await probe("snapshot")).busyBody, 5000, 30);
            const finalReads = await probe("snapshot", { doubleRaf: true });
            check("R10b parallel read_file batch settles fast equal-name siblings while slow first read stays spinning",
              midReads.steps.length === 3 && midReads.steps[0].running && midReads.steps[1].ok && midReads.steps[2].ok
              && !finalReads.busyBody,
              { midReads: midReads.steps });
          } finally {
            slowRelease.resolve();
          }
        }

        // 11. Assist lane: prose + slow find_files + fast reads, then Stop mid-batch -> zero false success on stopped sibling.
        {
          await cfg.update("assistModels", ["model-assist"], own.ConfigurationTarget.Global);
          const chat = Engine.newChat();
          chat.model = "model-assist"; chat.title = "Batch Assist"; chat.titleSource = "user";
          panel.chat = chat; panel.post(); await sleep(60);
          const findStarted = gate(), findRelease = gate();
          let readsDone = 0;
          const child = origToolsFor(chat);
          const origRun = child.run.bind(child);
          child.run = async (name, args, ctx) => {
            if (name === "find_files") { findStarted.resolve(); await findRelease.promise; }
            const res = await origRun(name, args, ctx);
            if (name === "read_file") readsDone++;
            return res;
          };
          panel.toolsFor = () => child;
          replyPlan = async ({ onText }) => {
            const body = 'Inspecting project files.\n```tool\n[{"tool":"find_files","glob":"bp_**/*.js"},{"tool":"read_file","path":"bp_a/index.js"},{"tool":"read_file","path":"bp_b/index.js"}]\n```';
            onText(body);
            return { content: body, calls: [], finishReason: "stop", usage: { prompt_tokens: 60, completion_tokens: 20 }, credits: null, ms: 20 };
          };
          try {
            await probe("setInput", { text: "Inspect on Assist" });
            await sleep(40);
            await probe("triggerSend", { via: "enter" });
            await findStarted.promise;
            await until(() => readsDone >= 2, 5000, 20);
            await sleep(350);
            const assistMid = await probe("snapshot", { doubleRaf: true });
            await saveEvidence("assist-batch-mid", { assistMid, readsDone });
            await probe("clickStop");
            await until(() => !panel.isChatBusy(chat.id), 10000);
            await until(async () => !(await probe("snapshot")).busyBody, 5000, 30);
            await probe("clickFold");
            await sleep(80);
            const assistStopped = await probe("snapshot", { doubleRaf: true });
            await saveEvidence("assist-batch-stopped", { assistStopped });
            check("R11 Assist batch settles fast reads while find_files is held and Stop marks held call neutral without false success",
              assistMid.steps.length === 3 && assistMid.steps[0].running && assistMid.steps[1].ok && assistMid.steps[2].ok
              && assistStopped.steps.length === 3 && assistStopped.steps[0].neutral && !assistStopped.steps[0].ok
              && assistStopped.steps[1].ok && assistStopped.steps[2].ok,
              { assistMid: assistMid.steps, assistStopped: assistStopped.steps });
          } finally {
            findRelease.resolve();
            await cfg.update("assistModels", [], own.ConfigurationTarget.Global);
          }
        }
      } finally {
        panel.toolsFor = origToolsFor;
      }
    }

    if (BATCH_ONLY) return;

    // 1. Gated final save in Tool AND Assist: single streamed answer throughout save (no #live duplicate),
    //    Thinking/Assist status cleared immediately with zero reappearance through idle, follow-up typing preserved.
    for (const lane of ["tool", "assist"]) {
      const chat = Engine.newChat();
      chat.model = lane === "assist" ? "model-assist" : "model-a";
      chat.title = `Gated ${lane}`;
      chat.titleSource = "user";
      await cfg.update("assistModels", lane === "assist" ? ["model-assist"] : [], own.ConfigurationTarget.Global);
      panel.chat = chat;
      panel.post();
      await sleep(60);

      const ansText = `Single streamed ${lane} answer END_${lane.toUpperCase()}.`;
      const hit = gate(), release = gate();
      finalSaveGate = { hit, release };
      hostTrace = {};
      replyPlan = async ({ onText }) => {
        await sleep(30);
        for (const chunk of ansText.match(/.{1,12}/g)) { onText(chunk); await sleep(15); }
        hostTrace.streamReturnedAt = Date.now();
        setImmediate(() => void probe("markStreamReturned", { at: hostTrace.streamReturnedAt }).catch(() => {}));
        return { content: ansText, calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 15 }, credits: null, ms: 90 };
      };
      await probe("setInput", { text: `Streamed ${lane} prompt` });
      await sleep(50);
      await probe("startTrace", { userNeedle: `Streamed ${lane} prompt`, answerNeedle: ansText });
      await probe("triggerSend", { via: "enter" });
      await hit.promise;
      // Wait for reveal buffer to finish draining while the final save is STILL gated open.
      const mid1 = await until(async () => {
        const s = await probe("snapshot", { doubleRaf: true, answerNeedle: ansText });
        return !s.hasLive && s.answers.length === 1 ? s : null;
      }, 4000, 40) || await probe("snapshot", { doubleRaf: true, answerNeedle: ansText });
      await probe("typeFollowUp", { text: "next prompt", stepMs: 25 });
      const mid2 = await probe("snapshot", { doubleRaf: true, answerNeedle: ansText });
      release.resolve();
      await until(() => !panel.isChatBusy(chat.id), 10000);
      await until(async () => !(await probe("snapshot")).busyBody, 5000, 30);
      const settled = await probe("snapshot", { doubleRaf: true, answerNeedle: ansText });
      await probe("clearInput");

      check(`R1 ${lane}: single streamed answer during gated save, no Thinking/status reappearance, typing preserved`,
        mid1.answers.length === 1 && !mid1.hasLive && !mid1.status && mid1.busyBody
        && mid2.answers.length === 1 && !mid2.hasLive && !mid2.status && mid2.inputValue === "next prompt" && mid2.focusedInput
        && settled.answers.length === 1 && !settled.hasLive && !settled.status && !settled.busyBody
        && !settled.trace.sawDuplicateLiveAndAnswer && !settled.trace.workStatusSeenDuringTyping && !settled.trace.workStatusReappeared,
        {
          mid1: { ans: mid1.answers.length, live: mid1.hasLive, st: mid1.status },
          mid2: { ans: mid2.answers.length, live: mid2.hasLive, st: mid2.status, input: mid2.inputValue },
          settled: { ans: settled.answers.length, busy: settled.busyBody, dup: settled.trace.sawDuplicateLiveAndAnswer, reappear: settled.trace.workStatusReappeared },
        });
    }
    await cfg.update("assistModels", [], own.ConfigurationTarget.Global);

    // 2. Steer during gated final save: single answer + single queued steer, delivered once after save settles.
    {
      const chat = Engine.newChat();
      chat.model = "model-a"; chat.title = "Steer in save"; chat.titleSource = "user";
      panel.chat = chat; panel.post(); await sleep(60);
      const hit = gate(), release = gate();
      finalSaveGate = { hit, release };
      let turns = 0;
      replyPlan = async ({ onText }) => {
        turns++;
        const out = turns === 1 ? "First gated answer END_S1." : "Steered reply END_S2.";
        onText(out);
        await sleep(20);
        return { content: out, calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 10 }, credits: null, ms: 20 };
      };
      await probe("setInput", { text: "Start turn" });
      await sleep(40);
      await probe("startTrace", { userNeedle: "Start turn", answerNeedle: "First gated answer END_S1." });
      await probe("triggerSend", { via: "enter" });
      await hit.promise;
      await until(async () => {
        const s = await probe("snapshot", { doubleRaf: true, answerNeedle: "First gated answer END_S1." });
        return !s.hasLive && s.answers.length === 1;
      }, 4000, 40);
      await probe("setInput", { text: "Queued during save" });
      await probe("triggerSend", { via: "enter" });
      const duringSteer = await until(async () => {
        const s = await probe("snapshot", { doubleRaf: true, answerNeedle: "First gated answer END_S1." });
        return s.users.filter(u => u.text.includes("Queued during save") && u.queued).length === 1 ? s : null;
      }, 4000, 40) || await probe("snapshot", { doubleRaf: true, answerNeedle: "First gated answer END_S1." });
      release.resolve();
      await until(() => turns === 2 && !panel.isChatBusy(chat.id), 10000);
      await until(async () => {
        const s = await probe("snapshot", { doubleRaf: true, answerNeedle: "Steered reply END_S2." });
        return !s.busyBody && s.answers.length === 1;
      }, 5000, 40);
      const afterSteer = await probe("snapshot", { doubleRaf: true, answerNeedle: "Steered reply END_S2." });
      check("R2 steer during gated final save shows single answer and delivers steer once",
        duringSteer.answers.length === 1 && !duringSteer.hasLive
        && duringSteer.users.filter(u => u.text.includes("Queued during save") && u.queued).length === 1
        && turns === 2 && afterSteer.answers.length === 1 && !afterSteer.busyBody,
        { duringAns: duringSteer.answers.length, live: duringSteer.hasLive, turns });
    }

    // 3. Slow preflight: honest local Sending… renders immediately, ticks 0:01, hands off to #status at 0:01 without reset.
    {
      const chat = Engine.newChat();
      chat.model = "model-a"; chat.title = "Preflight"; chat.titleSource = "user";
      panel.chat = chat; panel.post(); await sleep(60);
      const summary = await runTimedTurn("R3_preflight", {
        text: "Preflight honest timer", answerText: "Preflight ok END_PF.", ttftMs: 1200, preflightDelayMs: 1200,
      });
      check("R3 slow preflight paints local Sending… and preserves real elapsed timer across host start",
        summary.outgoingWasPending && typeof summary.inputToOutgoingRafMs === "number" && summary.maxUserDuplicates === 1
        && summary.timerFirstValue === "0:01"
        && summary.timerSamples.some(s => s.id === "sending" && s.clock === "0:01")
        && summary.timerSamples.some(s => s.id === "status" && (s.clock === "0:01" || s.clock === "0:02"))
        && !summary.workStatusReappearedAfterStreamReturn,
        { raf: summary.inputToOutgoingRafMs, samples: summary.timerSamples });
    }

    // 4. Late-EOF open stream: legitimate quiet Thinking… appears before EOF, clears on stream return with zero reappearance.
    {
      const chat = Engine.newChat();
      chat.model = "model-a"; chat.title = "Late EOF"; chat.titleSource = "user";
      panel.chat = chat; panel.post(); await sleep(60);
      const eofGate = gate();
      hostTrace = {};
      replyPlan = async ({ onText }) => {
        onText("Partial chunk before EOF.");
        await eofGate.promise;
        hostTrace.streamReturnedAt = Date.now();
        setImmediate(() => void probe("markStreamReturned", { at: hostTrace.streamReturnedAt }).catch(() => {}));
        return { content: "Partial chunk before EOF.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 8 }, credits: null, ms: 2400 };
      };
      await probe("setInput", { text: "Wait for EOF" });
      await sleep(40);
      await probe("startTrace", { userNeedle: "Wait for EOF", answerNeedle: "Partial chunk before EOF." });
      await probe("triggerSend", { via: "enter" });
      const sawQuiet = await until(async () => {
        const s = await probe("snapshot");
        return s.status?.id === "after-live" && s.status.visible ? s.status : null;
      }, 6000, 100);
      const beforeEof = await probe("snapshot");
      eofGate.resolve();
      await until(() => !panel.isChatBusy(chat.id), 10000);
      await until(async () => !(await probe("snapshot")).busyBody, 5000, 30);
      const doneSnap = await probe("snapshot", { doubleRaf: true });
      check("R4 open-stream pause shows legitimate quiet status, then clears cleanly on stream EOF without reappearing",
        !!sawQuiet && !doneSnap.status && !doneSnap.busyBody && !doneSnap.trace.workStatusReappeared,
        { sawQuiet, beforeEof: { st: beforeEof.status, live: beforeEof.hasLive, busy: beforeEof.busyBody }, doneStatus: doneSnap.status, reappear: doneSnap.trace.reappearedStatus });
    }

    // 5. Rejected send recovery (with paste attachment + type-ahead) & rapid double-Enter.
    {
      const chat = Engine.newChat();
      chat.model = "model-a"; chat.title = "Reject & double"; chat.titleSource = "user";
      panel.chat = chat;
      panel.attachments = [{ id: "att1", kind: "paste", name: "sample", lines: 2, text: "a\nb" }];
      panel.post(); await sleep(60);
      rejectNextSend = true;
      injectedPreflightDelayMs = 150;
      await probe("setInput", { text: "Will be rejected" });
      await sleep(40);
      await probe("startTrace", { userNeedle: "Will be rejected", answerNeedle: "" });
      await probe("triggerSend", { via: "enter" });
      await sleep(30);
      const midRej = await probe("snapshot");
      await probe("setInput", { text: "plus extra" });
      await until(async () => {
        const s = await probe("snapshot");
        return !s.users.some(u => u.pending) && s.inputValue.includes("Will be rejected");
      }, 5000, 40);
      injectedPreflightDelayMs = 0;
      const rejSnap = await probe("snapshot");
      check("R5 rejected send clears pending bubble, restores draft ahead of type-ahead, and keeps attachment",
        midRej.users.some(u => u.text.includes("Will be rejected") && u.pending)
        && !rejSnap.users.some(u => u.text.includes("Will be rejected"))
        && rejSnap.inputValue === "Will be rejected\n\nplus extra"
        && panel.attachments.some(a => a.id === "att1"),
        { input: rejSnap.inputValue, keptAtts: panel.attachments.length });
      panel.attachments = [];
      await probe("clearInput");
      panel.post(); await sleep(40);

      let sendCount = 0;
      replyPlan = async ({ onText }) => {
        sendCount++;
        await sleep(60);
        onText("Single reply END_DBL.");
        return { content: "Single reply END_DBL.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, credits: null, ms: 60 };
      };
      await probe("startTrace", { userNeedle: "Double enter msg", answerNeedle: "END_DBL." });
      await probe("doubleEnter", { text: "Double enter msg" });
      await until(() => !panel.isChatBusy(chat.id) && sendCount >= 1, 8000);
      await sleep(60);
      const dblSnap = await probe("snapshot");
      check("R6 rapid double-Enter sends once with zero duplicates",
        sendCount === 1 && dblSnap.trace.maxUserDuplicates === 1,
        { sendCount, maxDup: dblSnap.trace.maxUserDuplicates });
    }

    // 6. Gated active tool call (E4 — zero timing flake): hold tool open until ticking step clock is observed.
    {
      const chat = Engine.newChat();
      chat.model = "model-a"; chat.title = "Gated tool"; chat.titleSource = "user";
      panel.chat = chat; panel.post(); await sleep(60);
      const origRunTool = panel.tools.run.bind(panel.tools);
      const toolStarted = gate(), toolRelease = gate();
      let toolTurn = 0;
      panel.tools.run = async (name, args, ctx) => {
        if (name === "read_file" && args?.path === "synthetic-tool.txt") {
          toolStarted.resolve();
          await toolRelease.promise;
          return { output: "1\thello", summary: "Read synthetic-tool.txt · 1 line" };
        }
        return origRunTool(name, args, ctx);
      };
      replyPlan = async ({ onText }) => {
        toolTurn++;
        if (toolTurn === 1) {
          return {
            content: "Checking file…",
            calls: [{ id: "tc1", name: "read_file", arguments: JSON.stringify({ path: "synthetic-tool.txt" }) }],
            finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 15 }, credits: null, ms: 20,
          };
        }
        onText("Tool done END_TOOL.");
        return { content: "Tool done END_TOOL.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 10 }, credits: null, ms: 20 };
      };
      try {
        await probe("setInput", { text: "Run gated tool" });
        await sleep(40);
        await probe("startTrace", { userNeedle: "Run gated tool", answerNeedle: "END_TOOL." });
        await probe("triggerSend", { via: "enter" });
        await toolStarted.promise;
        const ticked = await until(async () => {
          const s = await probe("snapshot");
          return s.busyBody && s.steps.some(st => st.running && /\ds/.test(st.time)) ? s : null;
        }, 5000, 100);
        toolRelease.resolve();
        await until(() => !panel.isChatBusy(chat.id), 10000);
        await until(async () => !(await probe("snapshot")).busyBody, 5000, 30);
        const endTool = await probe("snapshot", { doubleRaf: true });
        check("R7 gated active tool keeps ticking step clock visible and clears cleanly on finish",
          !!ticked && !endTool.busyBody && !endTool.status,
          { midSteps: ticked?.steps || [], endBusy: endTool.busyBody, endStatus: endTool.status });
      } finally {
        toolRelease.resolve();
        panel.tools.run = origRunTool;
      }
    }

    // 7. Chat switch, real webview recreation, busy steer + Stop recovery.
    {
      replyPlan = async ({ signal }) => {
        await new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
        return { content: "never", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, credits: null, ms: 50 };
      };
      const chatA = Engine.newChat(); chatA.model = "model-a"; chatA.title = "Chat A"; chatA.titleSource = "user";
      const chatB = Engine.newChat(); chatB.model = "model-a"; chatB.title = "Chat B"; chatB.titleSource = "user";
      await panel.store.save(chatA);
      await panel.store.save(chatB);
      panel.chat = chatA; panel.post(); await sleep(50);

      await probe("setInput", { text: "Busy on A" });
      await sleep(40);
      await probe("triggerSend", { via: "enter" });
      const snapA1 = await until(async () => {
        const s = await probe("snapshot");
        return s.status?.clock === "0:01" ? s : null;
      }, 4000, 100);
      // Queue steer while busy
      await probe("setInput", { text: "Steer on A" });
      await probe("triggerSend", { via: "enter" });
      const snapSteer = await until(async () => {
        const s = await probe("snapshot");
        return s.users.filter(u => u.text.includes("Steer on A") && u.queued).length === 1 ? s : null;
      }, 4000, 50);
      // Switch to idle Chat B -> zero bleed
      await panel.receiveMessage(panel.view, { type: "open", id: chatB.id });
      await sleep(80);
      const snapB = await probe("snapshot");
      // Switch back to busy Chat A
      await panel.receiveMessage(panel.view, { type: "open", id: chatA.id });
      await sleep(80);
      const snapA2 = await probe("snapshot");
      // True webview recreation (dispose & mount a brand new WebviewPanel)
      await mountTab();
      await sleep(100);
      const snapReopen = await probe("snapshot");
      // Click Stop -> steered text recovers into #input cleanly
      await probe("clickStop");
      await until(() => !panel.isChatBusy(chatA.id), 8000);
      await sleep(100);
      const snapStop = await probe("snapshot");
      check("R8 chat switch, real webview recreation, and Stop steer recovery preserve per-chat timer and draft",
        !!snapA1 && !!snapSteer
        && !snapB.busyBody && !snapB.status
        && /^0:0[1-9]$/.test(snapA2.status?.clock || "")
        && /^0:0[1-9]$/.test(snapReopen.status?.clock || "")
        && !snapStop.busyBody && snapStop.inputValue.includes("Steer on A"),
        { A1: snapA1?.status, B: snapB.status, A2: snapA2.status, reopen: snapReopen.status, stopInput: snapStop.inputValue });
    }

    // 8. Combined synthetic chat: automatic memory enabled + delayed preflight send + gated final save with real commit.
    if (panel.knowledge?.memory) {
      const { commitLine } = require(path.join(REPO, "test", "memory-input.js"));
      await cfg.update("automaticMemory", true, own.ConfigurationTarget.Global);
      const chatM = Engine.newChat();
      chatM.model = "model-a"; chatM.title = "Combined memory"; chatM.titleSource = "user";
      panel.chat = chatM;
      panel.useChat(chatM);
      const [scope] = panel.knowledge.choices(chatM, true);
      if (scope) {
        const curMem = panel.knowledge.memory.read(scope);
        curMem.endpoint = panel.knowledge.memory.route(chatM).endpoint;
        curMem.grant = "resp-mem-grant";
        panel.knowledge.memory.write(scope, curMem);
        panel.post(); await sleep(60);

        const hit = gate(), release = gate();
        finalSaveGate = { hit, release };
        injectedPreflightDelayMs = 250;
        const ansVisible = "Noted: ledger exports use tabs.";
        hostTrace = {};
        replyPlan = async (req) => {
          req.beforeSend?.();
          req.onText?.(ansVisible);
          await sleep(20);
          hostTrace.streamReturnedAt = Date.now();
          setImmediate(() => void probe("markStreamReturned", { at: hostTrace.streamReturnedAt }).catch(() => {}));
          return {
            content: ansVisible + commitLine(req.messages, "Decision|ledger-exports|Use tabs for ledger exports."),
            calls: [], finishReason: "stop", usage: { prompt_tokens: 90, completion_tokens: 20 }, credits: null, ms: 30,
          };
        };
        await probe("setInput", { text: "Use tabs for ledger exports." });
        await sleep(40);
        await probe("startTrace", { userNeedle: "Use tabs for ledger exports.", answerNeedle: ansVisible });
        await probe("triggerSend", { via: "enter" });
        await sleep(30);
        const pendingSnap = await probe("snapshot");
        await hit.promise;
        const midMem = await until(async () => {
          const s = await probe("snapshot", { doubleRaf: true, answerNeedle: ansVisible });
          return !s.hasLive && s.answers.length === 1 ? s : null;
        }, 4000, 40) || await probe("snapshot", { doubleRaf: true, answerNeedle: ansVisible });
        release.resolve();
        await until(() => !panel.isChatBusy(chatM.id), 10000);
        await until(async () => !(await probe("snapshot")).busyBody, 5000, 30);
        injectedPreflightDelayMs = 0;
        const endMem = await probe("snapshot", { doubleRaf: true, answerNeedle: ansVisible });
        const savedFacts = panel.knowledge.memory.read(scope).facts;
        const diskText = panel.store.text(chatM.id);
        check("R9 combined automatic memory + delayed preflight + gated completion commits cleanly with single answer and no protocol leak",
          pendingSnap.users.some(u => u.text.includes("Use tabs for ledger exports.") && u.pending)
          && midMem.answers.length === 1 && !midMem.hasLive && !midMem.status
          && endMem.answers.length === 1 && !endMem.busyBody && !endMem.trace.sawDuplicateLiveAndAnswer
          && savedFacts.some(f => f.topic === "ledger-exports")
          && !diskText.includes("MEMORY_COMMIT"),
          { mid: { ans: midMem.answers.length, live: midMem.hasLive, st: midMem.status }, facts: savedFacts.map(f => f.topic) });
        if (panel.knowledge.memory.page && !TARGET) {
          const brain = await probe("memoryTab");
          check("brain reports committed memory in chat", brain.mode === "ready" && brain.activity === "Saved", brain);
          await probe("memoryTab", { width: 275, click: "#btn-memory" });
          const narrow = await until(async () => { const s = await probe("memoryTab"); return s.entry ? s : null; }, 4000);
          check("brain opens the saved entry on Memory in a narrow sidebar", narrow?.fits && narrow.selected === "stab-memory"
            && narrow.focus === narrow.selected && narrow.entry === "Use tabs for ledger exports.", narrow);
          const rules = await probe("memoryTab", { key: "ArrowLeft" });
          const advanced = await probe("memoryTab", { key: "End", width: 575 });
          check("Memory follows Rules and precedes Advanced with keyboard focus", rules.focus === "stab-rules" &&
            advanced.focus === "stab-advanced" && advanced.fits);
          await probe("memoryTab", { width: 0, click: "#btn-done" });
        }
      }
      await cfg.update("automaticMemory", false, own.ConfigurationTarget.Global);
    }
  } finally {
    if (tab) tab.dispose();
    own.window.showInformationMessage = quietInfo;
    own.window.showWarningMessage = quietWarn;
    await cfg.update("readOnly", prevReadOnly, own.ConfigurationTarget.Global);
    await cfg.update("model", prevModel, own.ConfigurationTarget.Global);
    await cfg.update("endpoint", prevEndpoint, own.ConfigurationTarget.Global);
    await cfg.update("automaticMemory", prevAutoMemory, own.ConfigurationTarget.Global);
    await cfg.update("assistModels", undefined, own.ConfigurationTarget.Global);
  }
}
