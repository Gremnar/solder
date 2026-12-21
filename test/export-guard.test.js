// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { exportGuard } = require("../src/export-guard.js");
const { createProject, exportEntries } = require("../src/projects.js");
const { writeZip } = require("../src/zip.js");
const { unzip } = require("../src/docs.js");

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "ex-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(top, "project");
  const profile = path.join(root, ".solder", "profile");
  const chats = path.join(profile, "chats");
  fs.mkdirSync(chats, { recursive: true });
  createProject(root);
  const secret = path.join(chats, "one.json");
  fs.writeFileSync(secret, "private-marker");
  const alias = path.join(top, "profile-link");
  fs.symlinkSync(profile, alias, "junction");
  const target = path.join(top, "output.zip");
  fs.writeFileSync(target, "previous");
  return { top, root, profile, chats, secret, alias, target };
}

test("both ZIP modes resolve linked project and storage roots and omit hard links to chats", async (t) => {
  const { top, root, alias, secret } = fixture(t);
  const linked = path.join(top, "linked-project");
  fs.symlinkSync(root, linked, "junction");
  fs.symlinkSync(alias, path.join(root, ".solder", "other-route"), "junction");
  fs.linkSync(secret, path.join(root, ".solder", "hard-link"));
  fs.writeFileSync(path.join(root, "AGENTS.md"), "public");
  const target = path.join(root, "old.zip");
  const source = process.platform === "win32" ? linked[0].toLowerCase() + linked.slice(1) : linked;
  const storage = process.platform === "win32" ? alias.toUpperCase() : alias;
  const sibling = path.join(root, ".solder", "PROFILE");
  const distinct = !fs.existsSync(sibling);
  if (distinct) {
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "one.json"), "public");
  }
  for (const mode of /** @type {const} */ (["own", "all"])) {
    fs.writeFileSync(target, "private-marker");
    const guard = await exportGuard(source, target, storage);
    const { entries } = await exportEntries(source, mode, undefined, { exclude: guard.exclude });
    const done = await writeZip(target, entries, { guard });
    assert.deepEqual(done.skipped, ["linked-project/.solder/hard-link"]);
    const back = unzip(fs.readFileSync(target), () => true);
    assert.deepEqual([...back.keys()].sort(), [
      ...(distinct ? ["linked-project/.solder/PROFILE/one.json"] : []),
      "linked-project/.solder/project.json", "linked-project/AGENTS.md",
    ]);
    for (const body of back.values()) assert.equal(body.includes("private-marker"), false);
  }
});

test("private source, destination, metadata and uncertain folder identities fail closed", async (t) => {
  const { top, root, profile, alias, secret, target } = fixture(t);
  await assert.rejects(exportGuard(alias, target, profile), /outside/);
  await assert.rejects(exportGuard(path.join(alias, "chats"), target, profile), /outside/);
  await assert.rejects(exportGuard(root, path.join(alias, "chats", "out.zip"), profile), /outside/);
  const guard = await exportGuard(root, target, path.join(root, ".solder"));
  await assert.rejects(exportEntries(root, "own", undefined, { exclude: guard.exclude }), /private/);
  const missing = path.join(top, "no-store");
  await assert.rejects(exportGuard(root, target, missing), /verify/);
  await exportGuard(root, target, profile, { workspace: missing }); // VS Code can reserve an unused workspace URI.
  const dangling = path.join(top, "dangling");
  fs.symlinkSync(missing, dangling, "junction");
  await assert.rejects(exportGuard(root, target, profile, { workspace: dangling }), /verify/);
  const linkedTarget = path.join(top, "linked.zip");
  fs.linkSync(secret, linkedTarget);
  const unsafe = await exportGuard(root, linkedTarget, profile);
  await assert.rejects(writeZip(linkedTarget, [], { guard: unsafe }), /verify/);
  assert.equal(fs.readFileSync(secret, "utf8"), "private-marker");
  assert.equal(fs.readFileSync(target, "utf8"), "previous");
});

test("a storage child junction cannot export private files under their physical directory name", async (t) => {
  const { root, profile, chats, target } = fixture(t);
  const relocated = path.join(root, ".solder", "other-name");
  fs.renameSync(chats, relocated);
  fs.symlinkSync(relocated, chats, "junction");
  const guard = await exportGuard(root, target, profile);
  const { entries } = await exportEntries(root, "own", undefined, { exclude: guard.exclude });
  assert.deepEqual(entries.map((e) => e.name), ["project/.solder/project.json"]);
  await writeZip(target, entries, { guard });
  const back = unzip(fs.readFileSync(target), () => true);
  assert.deepEqual([...back.keys()], ["project/.solder/project.json"]);
  assert.equal(fs.readFileSync(path.join(chats, "one.json"), "utf8"), "private-marker");
});

test("a directory swapped to a private junction after listing cannot supply ZIP bytes", async (t) => {
  const { root, chats, profile, target } = fixture(t);
  const dir = path.join(root, "public");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "one.json"), "public");
  const guard = await exportGuard(root, target, profile);
  const { entries } = await exportEntries(root, "all", undefined, { exclude: guard.exclude });
  fs.renameSync(dir, dir + "-old");
  fs.symlinkSync(chats, dir, "junction");
  const done = await writeZip(target, entries, { guard });
  assert.deepEqual(done.skipped, ["project/public/one.json"]);
  const back = unzip(fs.readFileSync(target), () => true);
  assert.deepEqual([...back.keys()], ["project/.solder/project.json"]);
});

test("a changed storage alias before publish leaves the existing ZIP intact", async (t) => {
  const { top, root, alias, target } = fixture(t);
  const guard = await exportGuard(root, target, alias);
  const { entries } = await exportEntries(root, "all", undefined, { exclude: guard.exclude });
  await assert.rejects(writeZip(target, entries, { guard, onEntry() {
    fs.unlinkSync(alias);
    fs.symlinkSync(root, alias, "junction");
  } }), /verify/);
  assert.equal(fs.readFileSync(target, "utf8"), "previous");
  assert.equal(fs.readdirSync(top).some((file) => file.endsWith(".part")), false);
});

test("a failed canonical lookup never falls back to the spelling of the storage path", async (t) => {
  const { root, alias, target } = fixture(t);
  const real = fs.promises.realpath;
  t.mock.method(fs.promises, "realpath", async (/** @type {string} */ file) => {
    if (file === alias) throw Object.assign(new Error("private path"), { code: "EACCES" });
    return real(file);
  });
  await assert.rejects(exportGuard(root, target, alias), /verify/);
  assert.equal(fs.readFileSync(target, "utf8"), "previous");
});

test("both panel ZIP modes omit private storage while preserving unrelated namesakes", async (t) => {
  const { root, top, profile } = fixture(t);
  const { ProjectList } = require("../src/projects.js");
  const { ChatStore } = require("../src/store.js");
  const { Engine } = require("../src/engine.js");
  const Module = /** @type {any} */ (require("node:module"));
  const load = Module._load;
  const api = {
    workspace: { getConfiguration: () => ({ get: (/** @type {string} */ _key, /** @type {any} */ value) => value }) },
    ProgressLocation: { Notification: 1 },
    window: { withProgress: (/** @type {any} */ _options, /** @type {any} */ task) => task({ report() {} }, { onCancellationRequested() {} }) },
  };
  Module._load = function (/** @type {string} */ name, /** @type {any[]} */ ...rest) {
    return name === "vscode" ? api : load.call(this, name, ...rest);
  };
  let Panel;
  try { Panel = require("../src/panel.js").SolderPanel; } finally { Module._load = load; }

  const projects = new ProjectList(path.join(profile, "projects.json"));
  projects.add(root);
  const store = new ChatStore(profile);
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "private-marker" });
  await store.save(chat);
  const history = store.text(chat.id);
  assert.match(String(history), /private-marker/);
  const dir = path.dirname(profile);
  const workspace = path.join(dir, "legacy"), scratch = path.join(dir, "scratch");
  for (const name of ["profile/backups/a", "profile/images/b", "profile/pastes/c", "profile/docs/docs.sqlite-wal",
    "profile/unknown", "legacy/chats/old.json", "scratch/chat/file"]) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "private-marker");
  }
  fs.mkdirSync(path.join(dir, "profile-copy"));
  fs.writeFileSync(path.join(dir, "profile-copy", "projects.json"), "public list");
  fs.writeFileSync(path.join(dir, "docs.sqlite-wal"), "public file");
  fs.writeFileSync(path.join(root, "code.js"), "project code");
  const panel = Object.assign(Object.create(Panel.prototype), {
    context: { globalStorageUri: { fsPath: profile }, storageUri: { fsPath: workspace } },
    projects, projectNames: new Map(), projectsView: {}, tools: { scratchRoot: () => scratch }, post() {},
  });
  for (const mode of ["own", "all"]) {
    const output = path.join(top, mode + ".zip");
    const result = await panel.exportProject(root, mode, output);
    assert.ok(result, panel.projectsView.notice);
    assert.deepEqual(result.skipped, []);
    const files = unzip(fs.readFileSync(output), () => true);
    assert.deepEqual([...files.keys()].sort(), ["project/.solder/docs.sqlite-wal", "project/.solder/profile-copy/projects.json",
      "project/.solder/project.json", ...(mode === "all" ? ["project/code.js"] : [])]);
    assert.equal(files.get("project/.solder/profile-copy/projects.json")?.toString(), "public list");
    assert.equal(files.get("project/.solder/docs.sqlite-wal")?.toString(), "public file");
    for (const [name, bytes] of files) assert.equal(bytes.includes("private-marker"), false, name);
  }
  assert.equal(await panel.exportProject(root, "own", store.file(chat.id)), null);
  assert.equal(store.text(chat.id), history);
});
