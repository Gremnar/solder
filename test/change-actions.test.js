// @ts-check
"use strict";
// A button names one displayed copy of one turn. Providers may reuse a call ID.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const load = /** @type {any} */ (Module)._load;
const windowStub = { showWarningMessage: async () => "Undo all", showInformationMessage() {} };
/** @type {any} */ (Module)._load = function (/** @type {string} */ name, /** @type {any[]} */ ...rest) {
  return name === "vscode" ? { window: windowStub } : load.call(this, name, ...rest);
};
const { SolderPanel } = require("../src/panel.js");
/** @type {any} */ (Module)._load = load;

function example(/** @type {string} */ id) {
  const messages = ["one", "two"].flatMap((name) => [
    { role: "user", content: name },
    { role: "assistant", content: "", tool_calls: [{ id: "same", type: "function",
      function: { name: "write_file", arguments: JSON.stringify({ path: name }) } }] },
    { role: "tool", tool_call_id: "same", content: "saved",
      meta: { summary: name, change: { path: name, shown: name } } },
  ]);
  return { id, title: id, messages };
}

function fixture() {
  /** @type {string[]} */
  const seen = [];
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    chat: example("first"), runs: new Map(), _itemsGen: 0, _itemsExtra: 0,
    post() {}, store: { refresh: () => "same", save: async () => { seen.push("save"); } },
    pathLock: { withPaths: async (/** @type {any} */ _paths, /** @type {Function} */ act) => act() },
    preview: { onFileChanged: async () => {} },
    tools: { undoStatus: () => "", undoLocks: () => [], undo: async (/** @type {any} */ c) => seen.push("undo " + c.path),
      review: async (/** @type {any} */ c) => seen.push("review " + c.path),
      reviewAll: async () => { seen.push("review all"); return { opened: 1, notes: [] }; } },
  });
  const address = () => ({ chatId: panel.chat.id, itemsKey: panel.itemsKey() });
  return { panel, address, seen };
}

test("Review and Undo ignore stale chats, transcripts, step IDs and unaddressed clicks", async () => {
  const { panel, address, seen } = fixture();
  const stale = address();
  panel.chat = example("second");
  const before = address();
  panel.chat = example("second"); // a fresh copy with the same length and IDs
  const renamed = address();
  // A peer's transcript can also be adopted in place by a title-only save.
  Object.assign(panel.chat, example("second"));
  const now = address();
  for (const type of ["review", "undo", "reviewTask", "undoTask"]) {
    const click = { type, id: "same", at: type.endsWith("Task") ? 3 : 5 };
    for (const invalid of [stale, before, renamed, {}, { ...now, itemsKey: "old" }, { ...now, chatId: "first" }])
      await panel.onMessage({ ...click, ...invalid });
    await panel.onMessage({ ...click, ...now, at: String(click.at) });
    await panel.onMessage({ ...click, ...now, at: -1 });
  }
  for (const type of ["undo", "review"]) {
    await panel.onMessage({ type, id: "another", at: 5, ...now });
    await panel.onMessage({ type, id: "same", at: 3, ...now });
    await panel.onMessage({ type, id: "same", ...now });
  }
  assert.deepEqual(seen, []);
  assert.ok(panel.chat.messages.every((/** @type {any} */ m) => !m.meta?.undone));
});

test("Review and Undo target the displayed result even when a provider reuses its ID", async () => {
  const { panel, address, seen } = fixture();
  const steps = panel.items().items.flatMap((/** @type {any} */ i) => i.kind === "fold" ? i.items : []);
  assert.deepEqual(steps.map((/** @type {any} */ step) => step.at), [2, 5]);
  const click = { ...address(), id: steps[1].id, at: steps[1].at };
  await panel.onMessage({ type: "review", ...click });
  await panel.onMessage({ type: "undo", ...click });
  await panel.onMessage({ type: "undo", ...click }); // replay
  assert.deepEqual(seen, ["review two", "undo two", "save"]);
  assert.ok(!panel.chat.messages[2].meta.undone && panel.chat.messages[5].meta.undone);
  await panel.onMessage({ type: "reviewTask", at: 0, ...address() });
  await panel.onMessage({ type: "undoTask", at: 0, ...address() });
  assert.deepEqual(seen.slice(3), ["review all", "undo one", "save"]);
});

test("Undo rechecks the displayed target after waiting for a file lock", async () => {
  for (const type of ["undo", "undoTask"]) {
    const { panel, address, seen } = fixture();
    const source = panel.chat;
    panel.pathLock.withPaths = async (/** @type {any} */ _paths, /** @type {Function} */ act) => {
      panel.chat = example("second");
      return act();
    };
    await panel.onMessage({ type, at: type === "undo" ? 5 : 3, id: "same", ...address() });
    assert.deepEqual(seen, []);
    assert.ok(!source.messages[5].meta.undone);
  }
});

test("a different chat starting work does not cancel a valid Undo all", async () => {
  const { panel, address, seen } = fixture();
  const background = { id: "other", chat: example("other") };
  panel.runs.set(background.id, background);
  panel.log = { event() {} };
  panel.pathLock.withPaths = async (/** @type {any} */ _paths, /** @type {Function} */ act) => {
    panel.onEvent({ type: "running", id: "same" }, background);
    return act();
  };
  await panel.onMessage({ type: "undoTask", at: 3, ...address() });
  assert.deepEqual(seen, ["undo two", "save"]);
});
