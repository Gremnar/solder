// @ts-check
"use strict";
// Exercise the real composer with synthetic input, storage and a minimal DOM.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

/** @param {Record<string, any>} [methods] */
function panelDocument(methods = {}) {
  const elements = new Map();
  function element() {
    const events = new Map();
    return /** @type {any} */ (new Proxy({
      value: "", textContent: "", innerHTML: "", title: "", dataset: {}, children: [], style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      querySelector: () => null, querySelectorAll: () => [], contains: () => false, closest: () => null,
      addEventListener: (/** @type {string} */ type, /** @type {Function} */ fn) => events.set(type, fn),
      emit: (/** @type {string} */ type, /** @type {any} */ event = {}) => events.get(type)?.(event),
      ...methods,
    }, { get: (obj, name) => Reflect.get(obj, name) ?? (() => element()) }));
  }
  const document = element();
  document.body = element();
  document.getElementById = (/** @type {string} */ id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  document.createTreeWalker = () => ({ nextNode: () => false });
  return document;
}

/** @param {any} panel @param {any} [stored] what a webview before this one left with setState */
function composer(panel, stored = {}) {
  const document = panelDocument();
  const input = document.getElementById("input");
  const posted = /** @type {any[]} */ ([]);
  let saved = stored;
  let alive = true;
  const sandbox = /** @type {any} */ ({
    document, NodeFilter: {}, performance: { now: () => 0 }, setInterval() {}, setTimeout() {}, clearTimeout() {},
    window: {},
    acquireVsCodeApi: () => ({ getState: () => saved, setState(/** @type {any} */ value) { saved = value; },
      postMessage(/** @type {any} */ message) { posted.push(message); } }),
  });
  let receive = (/** @type {any} */ _e) => {};
  sandbox.window.addEventListener = (/** @type {string} */ type, /** @type {any} */ fn) => { if (type === "message") receive = fn; };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.innerHeight = 800;
  const script = fs.readFileSync(path.join(__dirname, "../media/panel.js"), "utf8");
  vm.runInNewContext(script, sandbox);
  const send = panel.view.webview.postMessage;
  panel.view.webview.postMessage = (/** @type {any} */ data) => { send(data); receive({ data }); };
  const sync = () => {
    if (!alive) return; // a disposed webview gets nothing more
    const chat = panel.chat, note = panel.knowledge.pending.get(chat.id)?.chip;
    receive({ data: { type: "state", composer: panel.composerVersion(panel.settings()),
      chat: { id: chat.id, title: chat.title, items: [], compactAt: 100000 }, chats: panel.scopedChats(),
      attachments: [...panel.attachments.map((/** @type {any} */ a) => ({ ...a, label: a.name })), ...(note ? [note] : [])],
      visualIds: panel.attachments.filter((/** @type {any} */ a) => a.visual).map((/** @type {any} */ a) => a.id),
      models: [], model: "model-a", approvals: [], locks: {}, projectList: [], starters: [], steers: [], busy: false } });
  };
  let next = 0;
  async function flush() {
    while (next < posted.length) {
      const m = posted[next++];
      if (m.type === "draftPresence" || m.type === "draftReceived") await panel.onMessage(m);
    }
  }
  panel.post = sync;
  sync();
  return { input, posted, sync, flush, saved: () => saved, dispose() { alive = false; },
    /** A click on a chip above the box, as on its button. @param {string} chip */
    toggle(chip) { document.emit("click", { target: { closest: () => ({ dataset: { chip } }) } }); },
    /** The chips above the box, as drawn. */
    chips: () => document.getElementById("chips").innerHTML,
    async type(/** @type {string} */ text) { input.value = text; input.emit("input"); await flush(); },
    click() { document.getElementById("send").emit("click"); return posted.findLast(m => m.type === "send"); },
    async open(/** @type {string} */ id = "") {
      await panel.onMessage(id ? { type: "open", id } : { type: "new" });
      await flush();
    },
  };
}

module.exports = { composer, panelDocument };
