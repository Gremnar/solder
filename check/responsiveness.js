// @ts-nocheck
"use strict";
// Real-webview panel responsiveness measurement & regression check inside an isolated VS Code.
// Run via: node check/run.js responsiveness
// Optional env vars:
//   SOLDER_BENCH=1             Emit detailed JSON timeline metrics to SOLDER_BENCH_OUT (or log).
//   SOLDER_BENCH_TARGET=<dir>  Load SolderPanel + media/ from an archive (e.g. 0.11.2 in TEMP) for comparison.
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

const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 20000, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const val = fn();
    if (val) return val;
    await sleep(step);
  }
  return fn();
}

/** Probe injected into the REAL Chromium webview (after panel.js) to measure real DOM + rAF paint timings. */
function webviewProbeScript() {
  return `
(function() {
  const api = window.__probeApi;
  if (!api) return;
  const transcript = document.getElementById("transcript");
  const input = document.getElementById("input");
  const sendBtn = document.getElementById("send");

  let activeTrace = null;

  function visibleStatus() {
    const status = document.getElementById("status");
    if (status && status.offsetParent !== null) {
      const what = status.querySelector(".what")?.textContent || "";
      const clock = status.querySelector(".clock")?.textContent || "";
      return { id: "status", what: what.trim(), clock: clock.trim(), visible: true };
    }
    const after = document.getElementById("after-live");
    if (after && after.offsetParent !== null) {
      const op = parseFloat(getComputedStyle(after).opacity || "0");
      const waiting = after.classList.contains("waiting");
      const what = after.querySelector(".what")?.textContent || "";
      const clock = after.querySelector(".clock")?.textContent || "";
      return { id: "after-live", what: what.trim(), clock: clock.trim(), visible: !waiting && op > 0.05, waiting, opacity: op };
    }
    const sending = transcript.querySelector(".user.sending");
    if (sending && sending.offsetParent !== null) {
      const clock = sending.querySelector(".clock")?.textContent || "";
      return { id: "sending", what: "Sending…", clock: clock.trim(), visible: true };
    }
    return null;
  }

  function hasUserText(needle) {
    for (const el of transcript.querySelectorAll(".user")) {
      if ((el.textContent || "").includes(needle)) {
        return {
          found: true,
          pending: el.classList.contains("sending") || el.hasAttribute("data-pending-send"),
          queued: el.classList.contains("queued"),
          count: [...transcript.querySelectorAll(".user")].filter(n => (n.textContent || "").includes(needle)).length,
        };
      }
    }
    return { found: false, pending: false, queued: false, count: 0 };
  }

  function hasAnswerText(needle) {
    const live = document.getElementById("live");
    if (live && (live.textContent || "").includes(needle)) return { where: "live" };
    for (const el of transcript.querySelectorAll(".answer")) {
      if (el.id !== "live" && (el.textContent || "").includes(needle)) return { where: "answer" };
    }
    return null;
  }

  function sampleTrace() {
    const tr = activeTrace;
    if (!tr) return;
    const now = Date.now();
    const u = tr.userNeedle ? hasUserText(tr.userNeedle) : { found: false, count: 0 };
    if (u.found && !tr.outgoingDomAt) {
      tr.outgoingDomAt = now;
      tr.outgoingWasPending = u.pending;
      requestAnimationFrame(() => {
        if (activeTrace === tr && !tr.outgoingPaintedAt) tr.outgoingPaintedAt = Date.now();
      });
    }
    if (u.found && !u.pending && !tr.outgoingCommittedAt) {
      tr.outgoingCommittedAt = now;
      requestAnimationFrame(() => {
        if (activeTrace === tr && !tr.outgoingCommittedPaintedAt) tr.outgoingCommittedPaintedAt = Date.now();
      });
    }
    if (u.count > (tr.maxUserDuplicates || 0)) tr.maxUserDuplicates = u.count;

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
    if (tr.answerNeedle && !tr.finalAnswerDomAt) {
      const a = hasAnswerText(tr.answerNeedle);
      if (a) {
        tr.finalAnswerDomAt = now;
        tr.finalAnswerWhere = a.where;
        requestAnimationFrame(() => {
          if (activeTrace === tr && !tr.finalAnswerPaintedAt) tr.finalAnswerPaintedAt = Date.now();
        });
      }
    }
    if (tr.answerNeedle && tr.finalAnswerDomAt && !tr.finalAnswerCommittedAt) {
      const a = hasAnswerText(tr.answerNeedle);
      if (a && a.where === "answer") {
        tr.finalAnswerCommittedAt = now;
      }
    }
    const busyBody = document.body.classList.contains("busy");
    const hasVisibleWorkStatus = !!(st && st.visible && st.id !== "sending");
    if (tr.finalAnswerDomAt && !hasVisibleWorkStatus && !tr.workStatusClearedAt) {
      tr.workStatusClearedAt = now;
      requestAnimationFrame(() => {
        if (activeTrace === tr && !tr.workStatusClearedPaintedAt) tr.workStatusClearedPaintedAt = Date.now();
      });
    }
    if (tr.finalAnswerDomAt && !busyBody && !hasVisibleWorkStatus && !tr.statusClearedAt) {
      tr.statusClearedAt = now;
      requestAnimationFrame(() => {
        if (activeTrace === tr && !tr.statusClearedPaintedAt) tr.statusClearedPaintedAt = Date.now();
      });
    }
    if (tr.typingActive && hasVisibleWorkStatus) {
      tr.workStatusSeenDuringTyping = true;
      tr.lastWorkStatusDuringTyping = { at: now - tr.inputAt, busyBody, status: st };
    }
    if (tr.typingActive && busyBody) {
      tr.busyBodySeenDuringTyping = true;
    }
  }

  const mo = new MutationObserver(() => sampleTrace());
  mo.observe(transcript, { childList: true, subtree: true, characterData: true, attributes: true });
  mo.observe(document.body, { attributes: true, attributeFilter: ["class"] });

  setInterval(() => {
    if (activeTrace) sampleTrace();
  }, 40);

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m) return;
    if (activeTrace) {
      const now = Date.now();
      if (m.type === "state") {
        if (!activeTrace.firstStateAfterSendAt) activeTrace.firstStateAfterSendAt = now;
        if (m.busy && !activeTrace.busyTrueStateAt) activeTrace.busyTrueStateAt = now;
        if (!m.busy && activeTrace.busyTrueStateAt && !activeTrace.busyFalseStateAt) activeTrace.busyFalseStateAt = now;
        const items = m.chat?.items;
        if (Array.isArray(items) && activeTrace.userNeedle && !activeTrace.userStateDeliveredAt) {
          if (items.some(it => it.kind === "user" && String(it.text || "").includes(activeTrace.userNeedle))) {
            activeTrace.userStateDeliveredAt = now;
          }
        }
      } else if (m.type === "live") {
        if (!activeTrace.streamStartAt) activeTrace.streamStartAt = now;
        activeTrace.streamEndAt = now;
      }
    }
    if (m.type !== "__probeCmd") return;
    const { id, cmd } = m;
    const reply = (payload) => api.postMessage({ type: "__probeRes", id, ...payload });
    if (cmd === "ping") {
      reply({ ok: true, busy: document.body.classList.contains("busy"), inputValue: input.value });
    } else if (cmd === "startTrace") {
      activeTrace = {
        userNeedle: m.userNeedle || "",
        answerNeedle: m.answerNeedle || "",
        inputAt: 0,
        outgoingDomAt: 0,
        outgoingPaintedAt: 0,
        outgoingCommittedAt: 0,
        outgoingCommittedPaintedAt: 0,
        outgoingWasPending: false,
        maxUserDuplicates: 0,
        firstStateAfterSendAt: 0,
        busyTrueStateAt: 0,
        busyFalseStateAt: 0,
        userStateDeliveredAt: 0,
        timerFirstVisibleAt: 0,
        timerFirstValue: "",
        timerFirstStatus: "",
        timerFirstId: "",
        timerSamples: [],
        streamStartAt: 0,
        streamEndAt: 0,
        finalAnswerDomAt: 0,
        finalAnswerPaintedAt: 0,
        finalAnswerCommittedAt: 0,
        finalAnswerWhere: "",
        workStatusClearedAt: 0,
        workStatusClearedPaintedAt: 0,
        statusClearedAt: 0,
        statusClearedPaintedAt: 0,
        typingActive: false,
        workStatusSeenDuringTyping: false,
        lastWorkStatusDuringTyping: null,
        busyBodySeenDuringTyping: false,
        typingKeyLags: [],
        typingFinalValue: "",
        typingFocusKept: false,
      };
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
      if (m.via === "button") {
        sendBtn.click();
      } else {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      }
      sampleTrace();
      reply({ ok: true, inputAt: now, boxAfterSend: input.value });
    } else if (cmd === "typeFollowUp") {
      const text = m.text || "follow up";
      const stepMs = m.stepMs || 35;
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
          reply({
            ok: true,
            value: input.value,
            focused: document.activeElement === input,
            statusNow: visibleStatus(),
            busyBody: document.body.classList.contains("busy"),
          });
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
      sampleTrace();
      const users = [...transcript.querySelectorAll(".user")].map(el => ({
        text: (el.textContent || "").trim().slice(0, 80),
        pending: el.classList.contains("sending") || el.hasAttribute("data-pending-send"),
        queued: el.classList.contains("queued"),
      }));
      const steps = [...transcript.querySelectorAll(".step")].map(el => ({
        running: el.classList.contains("running") || !!el.querySelector(".time[data-since]"),
        time: el.querySelector(".time")?.textContent?.trim() || "",
        text: (el.textContent || "").trim().slice(0, 80),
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
        scrollTop: transcript.scrollTop,
        scrollHeight: transcript.scrollHeight,
        clientHeight: transcript.clientHeight,
      });
    } else if (cmd === "clearInput") {
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      reply({ ok: true });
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
    } else if (cmd === "clickStop") {
      document.getElementById("stop")?.click();
      reply({ ok: true });
    } else if (cmd === "emitReady") {
      api.postMessage({ type: "ready" });
      reply({ ok: true });
    }
  });
})();
`;
}

function summarizeTrace(name, tr, host) {
  const rel = (t) => (t && tr.inputAt ? t - tr.inputAt : null);
  return {
    scenario: name,
    inputToOutgoingDomMs: rel(tr.outgoingDomAt),
    inputToOutgoingPaintMs: rel(tr.outgoingPaintedAt),
    outgoingWasPending: tr.outgoingWasPending,
    inputToOutgoingCommittedMs: rel(tr.outgoingCommittedAt),
    inputToOutgoingCommittedPaintMs: rel(tr.outgoingCommittedPaintedAt),
    inputToHostRecvMs: rel(host.recvAt),
    inputToHostTurnCreatedMs: rel(host.turnCreatedAt),
    inputToHostUserSavedMs: rel(host.userSavedAt),
    inputToUserStateDeliveredMs: rel(tr.userStateDeliveredAt),
    inputToTimerFirstVisibleMs: rel(tr.timerFirstVisibleAt),
    timerFirstValue: tr.timerFirstValue,
    timerFirstStatus: tr.timerFirstStatus,
    timerFirstId: tr.timerFirstId,
    timerSamples: tr.timerSamples,
    inputToStreamStartMs: rel(tr.streamStartAt),
    inputToStreamEndMs: rel(tr.streamEndAt),
    inputToFinalAnswerDomMs: rel(tr.finalAnswerDomAt),
    inputToFinalAnswerPaintMs: rel(tr.finalAnswerPaintedAt),
    inputToHostDoneMs: rel(host.doneAt),
    inputToHostBusyFalseMs: rel(host.busyFalseAt),
    inputToWorkStatusClearedPaintMs: rel(tr.workStatusClearedPaintedAt),
    inputToStatusClearedPaintMs: rel(tr.statusClearedPaintedAt),
    answerToWorkStatusClearedMs: tr.workStatusClearedPaintedAt && tr.finalAnswerPaintedAt ? tr.workStatusClearedPaintedAt - tr.finalAnswerPaintedAt : null,
    answerToBusyFalseClearedMs: tr.statusClearedPaintedAt && tr.finalAnswerPaintedAt ? tr.statusClearedPaintedAt - tr.finalAnswerPaintedAt : null,
    hostDoneToBusyFalseMs: host.busyFalseAt && host.doneAt ? host.busyFalseAt - host.doneAt : null,
    workStatusSeenDuringTyping: tr.workStatusSeenDuringTyping,
    lastWorkStatusDuringTyping: tr.lastWorkStatusDuringTyping,
    busyBodySeenDuringTyping: tr.busyBodySeenDuringTyping,
    typingMaxLagMs: tr.typingKeyLags.length ? Math.max(...tr.typingKeyLags) : 0,
    typingFinalValue: tr.typingFinalValue,
    typingFocusKept: tr.typingFocusKept,
    maxUserDuplicates: tr.maxUserDuplicates,
  };
}

exports.run = async function () {
  fs.writeFileSync(LOG, `=== responsiveness ${new Date().toISOString()} target=${TARGET || "repo"}\n`);
  try {
    await Promise.race([
      main(),
      sleep(210000).then(() => log("!!! timed out")),
    ]);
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
  await cfg.update("readOnly", false, own.ConfigurationTarget.Global);
  await cfg.update("endpoint", "http://127.0.0.1:9/v1/chat/completions", own.ConfigurationTarget.Global);
  await cfg.update("model", "model-a", own.ConfigurationTarget.Global);

  const quietInfo = own.window.showInformationMessage;
  const quietWarn = own.window.showWarningMessage;
  const notices = [];
  own.window.showInformationMessage = async (t) => { notices.push(String(t)); return undefined; };
  own.window.showWarningMessage = async (t) => { notices.push(String(t)); return undefined; };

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

  // Scriptable fake gateway (local, zero network).
  let replyPlan = async ({ onText }) => {
    onText("Hello from Solder.");
    return { content: "Hello from Solder.", calls: [], finishReason: "stop", usage: { prompt_tokens: 100, completion_tokens: 10 }, credits: null, ms: 20 };
  };
  const fakeClient = {
    endpoint: "http://127.0.0.1:9/v1/chat/completions",
    reply: (req) => replyPlan(req),
  };
  panel.client = () => fakeClient;
  panel._client = fakeClient;

  // Instrument host timestamps without changing production behavior.
  let hostTrace = {};
  const origReceive = panel.receiveMessage.bind(panel);
  const origBeginRun = panel.beginRun.bind(panel);
  const origOnEvent = panel.onEvent.bind(panel);
  const origSave = panel.store.save.bind(panel.store);
  let injectedSaveDelayMs = 0;
  let injectedPreflightDelayMs = 0;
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
      if (rejectNextSend) {
        rejectNextSend = false;
        msg = { ...msg, composer: "stale-composer-token" };
      }
    }
    return origReceive(view, msg);
  };
  panel.beginRun = function (...args) {
    const run = origBeginRun(...args);
    if (run) hostTrace.turnCreatedAt = Date.now();
    return run;
  };
  panel.onEvent = function (event, run) {
    if (event?.type === "done") hostTrace.doneAt = Date.now();
    if (event?.type === "busy" && !event.busy) hostTrace.busyFalseAt = Date.now();
    return origOnEvent(event, run);
  };
  panel.store.save = async function (chat, opts) {
    if (injectedSaveDelayMs > 0) await sleep(injectedSaveDelayMs);
    const r = await origSave(chat, opts);
    if (!hostTrace.userSavedAt && hostTrace.recvAt) hostTrace.userSavedAt = Date.now();
    return r;
  };

  // Mount real Chromium webview with probe wrapper injected via nonce.
  const origHtml = panel.html.bind(panel);
  panel.html = (webview, media) => {
    let html = origHtml(webview, media);
    const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(html)[1];
    const pre = `<script nonce="${nonce}">(function(){const r=window.acquireVsCodeApi;const a=r();window.__probeApi=a;window.acquireVsCodeApi=()=>({postMessage(m){return a.postMessage(m);},getState(){return a.getState();},setState(s){return a.setState(s);}});})();</script>`;
    const post = `<script nonce="${nonce}">${webviewProbeScript()}</script>`;
    html = html.replace('<script nonce="' + nonce + '" src="', pre + '<script nonce="' + nonce + '" src="');
    html = html.replace("</body>", post + "</body>");
    return html;
  };

  const tab = vscode.window.createWebviewPanel("solder.resp", "Solder Responsiveness", vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });

  const probe = (cmd, extra = {}) => new Promise((resolve, reject) => {
    const id = ++probeSeq;
    const timer = setTimeout(() => { probeWaiters.delete(id); reject(new Error("probe timeout: " + cmd)); }, 15000);
    probeWaiters.set(id, (res) => { clearTimeout(timer); resolve(res); });
    tab.webview.postMessage({ type: "__probeCmd", id, cmd, ...extra });
  });

  const results = [];

  try {
    panel.resolveWebviewView({
      webview: tab.webview,
      get visible() { return tab.visible; },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    });
    await until(() => readyCount >= 1, 15000);
    await probe("ping");
    check("real panel webview mounted", true);

    async function runSendScenario(name, {
      text, via = "enter", answerText, streamChunks, ttftMs = 40, chunkDelayMs = 20,
      saveDelayMs = 0, preflightDelayMs = 0, typeAfterAnswer = false, waitBeforeSendMs = 0,
      pretypePauseMs = 120, memoryRecallMs = 0, memoryFinishMs = 0, assist = false,
    }) {
      if (assist) {
        await cfg.update("assistModels", ["model-assist"], own.ConfigurationTarget.Global);
        panel.chat.model = "model-assist";
      } else {
        await cfg.update("assistModels", [], own.ConfigurationTarget.Global);
        panel.chat.model = "model-a";
      }
      panel.post();
      await sleep(60);
      await probe("setInput", { text });
      await sleep(Math.max(pretypePauseMs, waitBeforeSendMs));
      injectedSaveDelayMs = saveDelayMs;
      injectedPreflightDelayMs = preflightDelayMs;
      hostTrace = {};
      const origStartMem = panel.knowledge?.memory?.start;
      if ((memoryRecallMs > 0 || memoryFinishMs > 0) && panel.knowledge?.memory) {
        panel.knowledge.memory.start = () => ({
          recall: async () => { if (memoryRecallMs > 0) await sleep(memoryRecallMs); return { binding: "b", mode: "Keywords", matches: [], change: "" }; },
          context: () => "",
          prepare: (req) => req,
          stream: () => (c) => c,
          extract: (r) => r,
          finish: () => {
            if (memoryFinishMs > 0) {
              const end = Date.now() + memoryFinishMs;
              while (Date.now() < end) { /* synthetic synchronous SQLite commit */ }
              return true;
            }
            return false;
          },
          done: false,
        });
      }
      replyPlan = async ({ onText }) => {
        if (ttftMs > 0) await sleep(ttftMs);
        const chunks = streamChunks || [answerText];
        let full = "";
        for (const c of chunks) {
          onText(c);
          full += c;
          if (chunkDelayMs > 0) await sleep(chunkDelayMs);
        }
        return { content: full, calls: [], finishReason: "stop", usage: { prompt_tokens: 120, completion_tokens: Math.ceil(full.length / 4) }, credits: null, ms: ttftMs + chunks.length * chunkDelayMs };
      };
      const answerNeedle = answerText.slice(-18);
      await probe("startTrace", { userNeedle: text, answerNeedle });
      await probe("triggerSend", { via });
      if (typeAfterAnswer) {
        for (let i = 0; i < 250; i++) {
          const snap = await probe("snapshot");
          if (snap.trace?.finalAnswerDomAt) break;
          await sleep(30);
        }
        await probe("typeFollowUp", { text: "next prompt", stepMs: 35 });
      }
      let finalSnap;
      for (let i = 0; i < 250; i++) {
        finalSnap = await probe("snapshot");
        if (finalSnap.trace?.statusClearedPaintedAt && !panel.isChatBusy(panel.chat.id)) break;
        await sleep(40);
      }
      injectedSaveDelayMs = 0;
      injectedPreflightDelayMs = 0;
      if (origStartMem && panel.knowledge?.memory) panel.knowledge.memory.start = origStartMem;
      const summary = summarizeTrace(name, finalSnap.trace, hostTrace);
      results.push(summary);
      if (BENCH) log("BENCH", JSON.stringify(summary));
      if (typeAfterAnswer) await probe("clearInput");
      return summary;
    }

    // ---- S1: Ordinary short history (Enter + Button, 3 samples)
    const s1 = [];
    for (let i = 1; i <= 3; i++) {
      s1.push(await runSendScenario(`S1_short_${i === 2 ? "button" : "enter"}_${i}`, {
        text: `Short question ${i}`,
        via: i === 2 ? "button" : "enter",
        answerText: `Short answer number ${i} complete.`,
        streamChunks: [`Short answer `, `number ${i} `, `complete.`],
        ttftMs: 40,
        chunkDelayMs: 25,
      }));
    }

    // ---- S2: Streaming reply + immediate follow-up typing (ordinary timing)
    const medAnswer = "Here is a detailed explanation of the issue. ".repeat(14) + "END_MED_ANSWER.";
    const s2 = await runSendScenario("S2_stream_600c_typing", {
      text: "Explain the medium change",
      answerText: medAnswer,
      streamChunks: medAnswer.match(/.{1,45}/g),
      ttftMs: 50,
      chunkDelayMs: 15,
      typeAfterAnswer: true,
    });

    const longAnswer = "```js\n" + Array.from({ length: 45 }, (_, i) => `function step${i}(x) { return x + ${i}; }`).join("\n") + "\n```\nDone with code END_CODE_ANSWER.";
    const s2b = await runSendScenario("S2b_stream_code_typing", {
      text: "Show code block",
      answerText: longAnswer,
      streamChunks: longAnswer.match(/[\s\S]{1,80}/g),
      ttftMs: 50,
      chunkDelayMs: 12,
      typeAfterAnswer: true,
    });

    // ---- S3: Slow TTFT (2.6s) -> timer must appear promptly at ~1s showing 0:01
    const s3 = await runSendScenario("S3_slow_ttft_2600ms_after_3500ms_idle", {
      text: "Check timer appearance",
      answerText: "Timer check reply END_TIMER.",
      ttftMs: 2600,
      chunkDelayMs: 10,
      waitBeforeSendMs: BENCH ? 3500 : 1200,
    });

    // ---- S3b: Long idle + slow FS save -> timer must belong to current turn (0:01, never stale 0:09)
    const s3b = await runSendScenario("S3b_stale_timer_after_9s_idle_injected_1200ms_save", {
      text: "After long idle",
      answerText: "Idle check reply END_IDLE.",
      ttftMs: 1500,
      chunkDelayMs: 10,
      saveDelayMs: 1200,
      waitBeforeSendMs: BENCH ? 9000 : 1500,
    });

    // ---- S4: Ordinary long history (~120 messages + 60 extra chats on disk)
    const chatsDir = panel.store.folder;
    for (let c = 0; c < 60; c++) {
      const dummy = Engine.newChat();
      dummy.id = "hist" + String(c).padStart(3, "0");
      dummy.title = "History chat " + c;
      dummy.home = panel.tools.root();
      dummy.messages = [{ role: "user", content: "q" }, { role: "assistant", content: "a" }];
      fs.writeFileSync(path.join(chatsDir, dummy.id + ".json"), JSON.stringify(dummy));
    }
    const bigChat = Engine.newChat();
    bigChat.model = "model-a";
    bigChat.title = "Long synthetic chat";
    bigChat.titleSource = "user";
    const bigChunk = "Line of synthetic code context for long history measurement.\n".repeat(45);
    for (let m = 0; m < 60; m++) {
      bigChat.messages.push(
        { role: "user", content: `(t)\n\nTurn ${m}`, meta: { typed: `Turn ${m}`, chips: [] } },
        { role: "assistant", content: `Answer ${m}:\n\n${bigChunk.slice(0, 2200)}` },
      );
    }
    panel.chat = bigChat;
    await panel.store.save(bigChat);
    panel.store.listed = null;
    panel.post();
    await sleep(150);
    const s4 = await runSendScenario("S4_long_history_120msgs_60chats", {
      text: "Long history send test",
      answerText: "Long history reply END_LONG.",
      ttftMs: 40,
      chunkDelayMs: 15,
      typeAfterAnswer: true,
    });

    // ---- S5: Synthetic slow filesystem (INJECTED +600ms save) + follow-up typing
    const s5 = await runSendScenario("S5_injected_600ms_fs_typing", {
      text: "Slow FS test message",
      answerText: "Slow FS reply END_SLOWFS.",
      streamChunks: ["Slow FS ", "reply ", "END_SLOWFS."],
      ttftMs: 1400,
      chunkDelayMs: 15,
      saveDelayMs: 600,
      typeAfterAnswer: true,
    });

    // ---- S5b: Synthetic slow host preflight (INJECTED +1200ms before host processes send)
    // Proves immediate honest local Sending… feedback AND honest elapsed timer across late host start.
    const s5b = await runSendScenario("S5b_injected_1200ms_preflight_honest_timer", {
      text: "Slow preflight message",
      answerText: "Preflight reply END_PREFLIGHT.",
      streamChunks: ["Preflight ", "reply ", "END_PREFLIGHT."],
      ttftMs: 1200,
      chunkDelayMs: 15,
      preflightDelayMs: 1200,
    });

    // ---- S6: Optional memory recall & finish (INJECTED +400ms recall, +250ms finish)
    const s6 = await runSendScenario("S6_injected_memory_400ms_recall_250ms_finish", {
      text: "Memory hook test message",
      answerText: "Memory reply END_MEM.",
      streamChunks: ["Memory ", "reply ", "END_MEM."],
      ttftMs: 1300,
      chunkDelayMs: 15,
      memoryRecallMs: 400,
      memoryFinishMs: 250,
      typeAfterAnswer: true,
    });

    // ---- S7: Assist lane short turn
    const s7 = await runSendScenario("S7_assist_lane", {
      text: "Assist question",
      answerText: "Assist answer complete END_ASSIST.",
      streamChunks: ["Assist ", "answer ", "complete END_ASSIST."],
      ttftMs: 1300,
      chunkDelayMs: 15,
      assist: true,
      typeAfterAnswer: true,
    });

    if (BENCH_OUT) {
      fs.writeFileSync(BENCH_OUT, JSON.stringify({ target: TARGET || "repo", results }, null, 2));
    }

    // ---- Regression assertions for our fixed build (skip strict post-fix checks when benchmarking 0.11.2 archive)
    if (!TARGET) {
      check("S1 outgoing paint < 150ms across Enter & Button", s1.every(r => r.inputToOutgoingPaintMs !== null && r.inputToOutgoingPaintMs < 150 && r.maxUserDuplicates === 1),
        s1.map(r => r.inputToOutgoingPaintMs));
      check("S2/S2b/S4/S5/S6/S7 no Thinking… visible while typing", [s2, s2b, s4, s5, s6, s7].every(r => !r.workStatusSeenDuringTyping && r.typingFinalValue === "next prompt" && r.typingFocusKept),
        [s2, s2b, s4, s5, s6, s7].map(r => ({ s: r.scenario, seen: r.workStatusSeenDuringTyping, clear: r.answerToWorkStatusClearedMs })));
      check("S1/S2/S2b/S3/S7 status clears promptly (< 200ms after answer)", [s1[0], s1[1], s1[2], s2, s2b, s3, s7].every(r => r.answerToBusyFalseClearedMs !== null && r.answerToBusyFalseClearedMs < 200),
        [s1[0], s1[1], s1[2], s2, s2b, s3, s7].map(r => ({ s: r.scenario, ms: r.answerToBusyFalseClearedMs })));
      check("S3 timer first appears at ~1s showing 0:01", s3.timerFirstValue === "0:01" && s3.inputToTimerFirstVisibleMs >= 950 && s3.inputToTimerFirstVisibleMs < 1800,
        { val: s3.timerFirstValue, ms: s3.inputToTimerFirstVisibleMs });
      check("S3b timer belongs to current turn (0:01, never stale)", s3b.timerFirstValue === "0:01" && s3b.hostDoneToBusyFalseMs < 150,
        { val: s3b.timerFirstValue, ms: s3b.inputToTimerFirstVisibleMs, doneToFalse: s3b.hostDoneToBusyFalseMs });
      check("S5b slow preflight paints local Sending immediately and preserves elapsed timer",
        s5b.outgoingWasPending && s5b.inputToOutgoingPaintMs < 150 && s5b.timerFirstValue === "0:01" && s5b.inputToTimerFirstVisibleMs >= 950 && s5b.inputToTimerFirstVisibleMs < 1600
        && s5b.timerSamples.some(x => x.id === "status" && (x.clock === "0:01" || x.clock === "0:02")),
        { paint: s5b.inputToOutgoingPaintMs, first: s5b.timerFirstValue, at: s5b.inputToTimerFirstVisibleMs, samples: s5b.timerSamples });

      // ---- E1: Rejected send clears local Sending… and restores draft + type-ahead
      await cfg.update("assistModels", [], own.ConfigurationTarget.Global);
      const edgeChat = Engine.newChat();
      edgeChat.model = "model-a";
      edgeChat.title = "Edge cases";
      edgeChat.titleSource = "user";
      panel.chat = edgeChat;
      panel.post();
      await sleep(80);
      rejectNextSend = true;
      injectedPreflightDelayMs = 150;
      await probe("setInput", { text: "Will be rejected" });
      await sleep(60);
      await probe("startTrace", { userNeedle: "Will be rejected", answerNeedle: "" });
      await probe("triggerSend", { via: "enter" });
      await sleep(25);
      const midRejSnap = await probe("snapshot");
      await probe("setInput", { text: "plus extra" });
      await sleep(260);
      injectedPreflightDelayMs = 0;
      const rejSnap = await probe("snapshot");
      check("E1 rejected send shows Sending… briefly, then removes it and restores draft + type-ahead",
        midRejSnap.users.some(u => u.text.includes("Will be rejected") && u.pending)
        && !rejSnap.users.some(u => u.text.includes("Will be rejected"))
        && rejSnap.inputValue.includes("Will be rejected") && rejSnap.inputValue.includes("plus extra"),
        { midUsers: midRejSnap.users, users: rejSnap.users, input: rejSnap.inputValue });
      await probe("clearInput");

      // ---- E2: Rapid double-Enter sends once without duplicates
      let sendCount = 0;
      replyPlan = async ({ onText }) => {
        sendCount++;
        await sleep(80);
        onText("Single reply END_DOUBLE.");
        return { content: "Single reply END_DOUBLE.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, credits: null, ms: 80 };
      };
      await probe("startTrace", { userNeedle: "Double enter msg", answerNeedle: "END_DOUBLE." });
      await probe("doubleEnter", { text: "Double enter msg" });
      await until(() => !panel.isChatBusy(panel.chat.id) && sendCount >= 1, 8000);
      await sleep(120);
      const dblSnap = await probe("snapshot");
      check("E2 rapid double-Enter sends once with zero duplicates",
        sendCount === 1 && dblSnap.trace.maxUserDuplicates === 1 && dblSnap.users.filter(u => u.text.includes("Double enter msg")).length === 1,
        { sendCount, maxDup: dblSnap.trace.maxUserDuplicates, users: dblSnap.users.length });

      // ---- E3: Busy steering shows queued pending -> queued without duplicates, Stop recovers steered text
      let releaseSlow = null;
      replyPlan = async ({ signal }) => {
        await new Promise((resolve, reject) => {
          releaseSlow = resolve;
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
        return { content: "never", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, credits: null, ms: 50 };
      };
      await probe("setInput", { text: "Main running task" });
      await sleep(50);
      await probe("startTrace", { userNeedle: "Main running task", answerNeedle: "" });
      await probe("triggerSend", { via: "enter" });
      await until(() => panel.isChatBusy(panel.chat.id), 5000);
      await sleep(120);
      await probe("setInput", { text: "Steered note" });
      await sleep(50);
      await probe("triggerSend", { via: "enter" });
      await sleep(150);
      const steerSnap = await probe("snapshot");
      const queuedSteers = steerSnap.users.filter(u => u.text.includes("Steered note") && u.queued);
      await probe("clickStop");
      await until(() => !panel.isChatBusy(panel.chat.id), 8000);
      await sleep(150);
      const afterStopSnap = await probe("snapshot");
      check("E3 busy steering avoids duplicates and Stop recovers steered draft into input",
        queuedSteers.length === 1 && afterStopSnap.inputValue.includes("Steered note") && !afterStopSnap.busyBody,
        { queuedSteers, inputAfterStop: afterStopSnap.inputValue, busy: afterStopSnap.busyBody });
      await probe("clearInput");

      // ---- E4: Active tool call keeps step spinner & step timer visible (no false clear)
      const origRunTool = panel.tools.run.bind(panel.tools);
      let toolCallTurn = 0;
      panel.tools.run = async (name, args, ctx) => {
        if (name === "read_file" && args?.path === "synthetic-tool.txt") {
          await sleep(1300);
          return { output: "1\thello", summary: "Read synthetic-tool.txt · 1 line" };
        }
        return origRunTool(name, args, ctx);
      };
      replyPlan = async ({ onText }) => {
        toolCallTurn++;
        if (toolCallTurn === 1) {
          return {
            content: "Checking file…",
            calls: [{ id: "tc1", name: "read_file", arguments: JSON.stringify({ path: "synthetic-tool.txt" }) }],
            finishReason: "tool_calls",
            usage: { prompt_tokens: 60, completion_tokens: 15 }, credits: null, ms: 30,
          };
        }
        onText("Tool done END_TOOL.");
        return { content: "Tool done END_TOOL.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 10 }, credits: null, ms: 20 };
      };
      await probe("setInput", { text: "Run a real tool step" });
      await sleep(50);
      await probe("startTrace", { userNeedle: "Run a real tool step", answerNeedle: "END_TOOL." });
      await probe("triggerSend", { via: "enter" });
      await sleep(1150);
      const midToolSnap = await probe("snapshot");
      await until(() => !panel.isChatBusy(panel.chat.id), 10000);
      await sleep(120);
      const endToolSnap = await probe("snapshot");
      panel.tools.run = origRunTool;
      check("E4 active tool stays visibly running with ticking step clock and clears after answer",
        midToolSnap.busyBody && midToolSnap.steps.some(s => s.running && /\ds/.test(s.time)) && !endToolSnap.busyBody && !endToolSnap.status,
        { midBusy: midToolSnap.busyBody, midSteps: midToolSnap.steps, endBusy: endToolSnap.busyBody, endStatus: endToolSnap.status });

      // ---- E5: Chat switch & webview reopen preserve per-chat real elapsed timer without cross-chat bleed
      replyPlan = async ({ signal }) => {
        await new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
        return { content: "done", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, credits: null, ms: 50 };
      };
      const chatA = Engine.newChat(); chatA.model = "model-a"; chatA.title = "Chat A"; chatA.titleSource = "user";
      const chatB = Engine.newChat(); chatB.model = "model-a"; chatB.title = "Chat B"; chatB.titleSource = "user";
      await panel.store.save(chatA);
      await panel.store.save(chatB);
      panel.chat = chatA;
      panel.post();
      await sleep(60);
      await probe("setInput", { text: "Busy on A" });
      await sleep(50);
      await probe("startTrace", { userNeedle: "Busy on A", answerNeedle: "" });
      await probe("triggerSend", { via: "enter" });
      await sleep(1350);
      const snapA1 = await probe("snapshot");
      // Switch to idle Chat B
      await panel.receiveMessage(panel.view, { type: "open", id: chatB.id });
      await sleep(120);
      const snapB = await probe("snapshot");
      // Switch back to busy Chat A
      await panel.receiveMessage(panel.view, { type: "open", id: chatA.id });
      await sleep(120);
      const snapA2 = await probe("snapshot");
      // Simulate webview reopen (`ready`)
      await probe("emitReady");
      await sleep(150);
      const snapA3 = await probe("snapshot");
      await probe("clickStop");
      await until(() => !panel.isChatBusy(chatA.id), 8000);
      check("E5 timer stays isolated on chat switch and preserves real elapsed time on return/reopen",
        snapA1.status?.clock === "0:01"
        && !snapB.busyBody && !snapB.status
        && /^0:0[1-9]$/.test(snapA2.status?.clock || "")
        && /^0:0[1-9]$/.test(snapA3.status?.clock || ""),
        { A1: snapA1.status, B: { busy: snapB.busyBody, status: snapB.status }, A2: snapA2.status, A3: snapA3.status });
    } else {
      check("archive benchmark completed", results.length === 12, results.length);
    }
  } finally {
    tab.dispose();
    own.window.showInformationMessage = quietInfo;
    own.window.showWarningMessage = quietWarn;
    await cfg.update("readOnly", prevReadOnly, own.ConfigurationTarget.Global);
    await cfg.update("model", prevModel, own.ConfigurationTarget.Global);
    await cfg.update("endpoint", prevEndpoint, own.ConfigurationTarget.Global);
    await cfg.update("assistModels", undefined, own.ConfigurationTarget.Global);
  }
}
