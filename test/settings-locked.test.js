// @ts-check
"use strict";
// Settings' locked fields as the real webview script draws them, in a minimal DOM: what the badge and the tooltip say.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

/** The panel's script with one Settings state posted to it: the Settings screen's HTML, and its fields as drawn. @param {any} settings */
function drawSettings(settings) {
  const elements = new Map();
  /** @type {any[]} */
  const fields = [];
  function element() {
    return /** @type {any} */ (new Proxy({
      value: "", textContent: "", innerHTML: "", title: "", dataset: {}, children: [], style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      querySelector: () => null, contains: () => false, closest: () => null, addEventListener() {},
      setAttribute() {}, removeAttribute() {}, focus() {},
      querySelectorAll(/** @type {string} */ selector) {
        if (!/data-s?field/.test(selector)) return [];
        // The fields in the HTML just drawn, each once.
        fields.length = 0;
        for (const match of String(this.innerHTML).matchAll(/data-(s?field)="([^"]*)"/g)) {
          fields.push({ dataset: { [match[1]]: match[2] }, disabled: false, title: "" });
        }
        return fields;
      },
    }, { get: (obj, name) => Reflect.get(obj, name) ?? (() => element()) }));
  }
  const document = element();
  document.body = element();
  document.getElementById = (/** @type {string} */ id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  document.createTreeWalker = () => ({ nextNode: () => false });
  const sandbox = /** @type {any} */ ({
    document, NodeFilter: {}, performance: { now: () => 0 }, setInterval() {}, setTimeout() {}, clearTimeout() {},
    requestAnimationFrame() {}, window: {},
    acquireVsCodeApi: () => ({ getState: () => ({}), setState() {}, postMessage() {} }),
  });
  let receive = (/** @type {any} */ _e) => {};
  sandbox.window.addEventListener = (/** @type {string} */ type, /** @type {any} */ fn) => { if (type === "message") receive = fn; };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../media/panel.js"), "utf8"), sandbox);
  receive({ data: { type: "state", settings, chat: { id: "c1", title: "", items: [], compactAt: 100000 }, chats: [], attachments: [],
    models: [], model: "model-a", approvals: [], locks: {}, projectList: [], starters: [], steers: [], busy: false, readOnly: true } });
  return { html: String(document.getElementById("transcript").innerHTML), fields };
}

/** A Settings state with the access switch locked, and anything else given. @param {any} more */
const settingsState = (more) => ({ tab: "connection", endpoint: "https://gateway.invalid/v1", hasKey: true, models: [], model: "model-a",
  docs: [], orgDocs: [], kinds: [], skills: [], skillsFolders: [], orgSkills: [], skillsHome: "skills", scratchDefault: "scratch",
  scratchFolder: "", instructionFiles: "AGENTS.md", rules: "", orgRules: "", modelFilter: "", toolModels: "", embeddingModel: "",
  embeddingsCache: "", effort: "low", promptCaching: "auto", compactAt: "", maxRounds: "", assistMaxRounds: "", assistCarryTokens: "",
  assistSessionBlock: "", storageLimit: "", embedBudget: "", embedRate: "", docsSearch: "keyword", notifyWhenAway: "off",
  autoPreview: "off", version: "", access: "read", ...more });

test("Memory shows the managed automatic memory switch and keeps written rules editable", () => {
  const { html, fields } = drawSettings(settingsState({ tab: "memory", automaticMemory: "off", locked: { automaticMemory: true } }));
  assert.match(html, /id="sf-automaticMemory-label">.*Set by your organization/);
  assert.match(html, /data-sfield="automaticMemory" data-value="off" aria-pressed="true"/);
  assert.deepEqual(fields.filter(f => f.dataset.sfield === "automaticMemory").map(f => f.disabled), [true, true]);
  assert.deepEqual(Array.from(html.matchAll(/role="tab" id="stab-(\w+)"/g), m => m[1]), ["connection", "docs", "skills", "rules", "memory", "advanced"]);
  const rules = drawSettings(settingsState({ tab: "rules" }));
  assert.equal(rules.fields.find(f => f.dataset.field === "rules")?.disabled, false);
  assert.doesNotMatch(rules.html + drawSettings(settingsState({ tab: "advanced" })).html, /sf-automaticMemory/);
});

test("Settings' locked access switch says the organization's settings couldn't be read while they can't, and who set it otherwise", () => {
  const unread = drawSettings(settingsState({ locked: { access: true }, policyError: "Your organization's settings for Solder couldn't be read (EACCES), so Solder won't connect, and stays read-only, until they can be. Ask your IT team." }));
  const accessLabel = /id="sf-access-label">([\s\S]*?)<\/div>/.exec(unread.html)?.[1] || "";
  assert.match(accessLabel, /<span class="org">Your organization's settings couldn't be read<\/span>/, accessLabel);
  assert.doesNotMatch(accessLabel, /Set by your organization/);
  const access = unread.fields.filter((f) => f.dataset.sfield === "access");
  assert.equal(access.length, 2, "both of the access switch's buttons are drawn");
  for (const button of access) {
    assert.equal(button.disabled, true);
    assert.equal(button.title, "Your organization's settings for Solder couldn't be read, so Solder stays read-only until they can be.");
  }

  // The organization's own ReadOnly setting, read: set by the organization, as before. So is any other locked field during a read error.
  const set = drawSettings(settingsState({ locked: { access: true, effort: true } }));
  assert.match(/id="sf-access-label">([\s\S]*?)<\/div>/.exec(set.html)?.[1] || "", /<span class="org">Set by your organization<\/span>/);
  for (const button of set.fields.filter((f) => f.dataset.sfield === "access")) assert.equal(button.title, "Set by your organization");
  const both = drawSettings(settingsState({ locked: { access: true, effort: true }, policyError: "couldn't be read" }));
  assert.match(/id="sf-effort-label">([\s\S]*?)<\/div>/.exec(both.html)?.[1] || "", /<span class="org">Set by your organization<\/span>/);
  for (const button of both.fields.filter((f) => f.dataset.sfield === "effort")) assert.equal(button.title, "Set by your organization");

  // Unlocked: no badge, and the switch can be used.
  const open = drawSettings(settingsState({ locked: {} }));
  assert.doesNotMatch(/id="sf-access-label">([\s\S]*?)<\/div>/.exec(open.html)?.[1] || "", /class="org"/);
  for (const button of open.fields.filter((f) => f.dataset.sfield === "access")) assert.equal(button.disabled, false);
});

test("Settings shows a one-click Reload Window button when Brain settings are unregistered or a save requires reload", () => {
  const mem = drawSettings(settingsState({ tab: "memory", automaticMemory: "off", memoryMissing: false, brainMissing: true, needsReload: true }));
  assert.match(mem.html, /Some Brain settings aren’t registered yet/);
  assert.equal((mem.html.match(/data-sact="reloadWindow"/g) || []).length, 1, "one Reload Window button on Memory tab");

  const adv = drawSettings(settingsState({ tab: "advanced", needsReload: true, notice: "Reload needed", noticeKind: "bad" }));
  assert.equal((adv.html.match(/data-sact="reloadWindow"/g) || []).length, 1, "Reload Window button shown on non-Memory tab when needsReload is set");
});
