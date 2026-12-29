// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Knowledge, scopes, snapshot, freshness, problem } = require("../src/knowledge.js");
const { KnowledgeUI } = require("../src/knowledge-ui.js");
const { createProject, ProjectList } = require("../src/projects.js");
const { sqliteOverview } = require("../src/docs.js");

const entry = { kind: "Decision", text: "Keep the queue ordered", source: null };

/** @param {import("node:test").TestContext} t */
function workspace(t) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "kn-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }));
  const a = path.join(top, "a"), b = path.join(top, "ab");
  for (const root of [a, b]) fs.mkdirSync(root);
  const file = path.join(a, "readme.md");
  fs.writeFileSync(file, "first\nsecond\n");
  const env = { roots: [a], chat: { id: "a" }, storage: path.join(top, "store"), trusted: true, remote: false };
  const [scope] = scopes(env);
  return { env, store: new Knowledge(env.storage), file, a, b, scope, top };
}

test("scope matches the chosen root across chats, never an ambiguous fallback or a replacement directory", (t) => {
  const { env, a, b, top, scope } = workspace(t);
  const multi = { ...env, roots: [a, b], chat: { id: "b" } };
  const [first, second] = scopes(multi);
  assert.equal(scope.key, first.key);
  assert.notEqual(scope.binding, first.binding);
  assert.notEqual(first.key, second.key);
  assert.deepEqual(scopes({ ...multi, chat: { folder: b } }).map((s) => s.key), [second.key]);
  assert.deepEqual(scopes({ ...multi, chat: { folder: ".", home: b } }).map((s) => s.key), [second.key]);
  for (const override of [{ remote: true }, { trusted: false }, { roots: [] }, { chat: { folder: b } },
    { chat: { home: b } }, { storage: a }, { roots: ["//server/share"] }])
    assert.throws(() => scopes({ ...env, ...override }));
  const alias = path.join(top, "alias");
  fs.symlinkSync(a, alias, "junction");
  const [same] = scopes({ ...env, roots: [alias] });
  assert.equal(same.key, scope.key);
  assert.notEqual(same.binding, scope.binding);
  fs.renameSync(a, path.join(top, "old"));
  fs.mkdirSync(a);
  assert.notEqual(scopes(env)[0].key, scope.key);
});

test("only a currently listed project inside the matching workspace owns its notes", (t) => {
  const { env, scope, a, b, store } = workspace(t);
  const project = { ...env, chat: { project: a } };
  createProject(a);
  assert.throws(() => scopes(project));
  const list = new ProjectList(path.join(env.storage, "projects.json"));
  list.add(a);
  const [owned] = scopes(project);
  store.save(owned, entry);
  assert.deepEqual(store.list(scope), []);
  assert.throws(() => scopes({ ...project, roots: [b] }));
  assert.throws(() => scopes({ ...project, roots: [a, b], chat: { project: a, folder: b } }));
  list.remove(a);
  assert.throws(() => scopes(project));
  list.add(a);
  fs.unlinkSync(path.join(a, ".solder", "project.json"));
  assert.throws(() => scopes(project));
});

test("a nested DFS chat needs a confirmed share and storage must stay local", { skip: process.platform !== "win32" }, t => {
  const { env, a, b } = workspace(t);
  const child = path.join(b, "child");
  fs.mkdirSync(child);
  let link = "\\\\dfs.invalid\\one\\folder", redirected = false;
  const native = fs.realpathSync.native, lstat = fs.lstatSync;
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ file) => {
    if (file === b || file === child) throw Object.assign(new Error("unresolved"), { code: "EPERM" });
    if (redirected && file === env.storage) return link;
    return native(file);
  });
  t.mock.method(fs, "lstatSync", (/** @type {string} */ file, /** @type {any} */ opts) =>
    file === b ? { isSymbolicLink: () => true } : lstat(file, opts));
  t.mock.method(fs, "readlinkSync", () => link);
  const multi = { ...env, shares: true, roots: [a, b], chat: { home: b, folder: "child" } };
  const first = scopes(multi, true)[0];
  assert.equal(first.root, path.join(link, "child"));
  assert.equal(scopes(multi)[0].root, link);
  link = "\\\\dfs.invalid\\two\\folder";
  assert.notEqual(scopes(multi, true)[0].key, first.key);
  redirected = true;
  assert.throws(() => scopes(multi), /local Solder storage/);
  redirected = false;
  link = b;
  assert.throws(() => scopes({ ...multi, chat: { folder: a } }, true), /confirm the location of workspace folder 2 in VS Code Explorer.*separate window/);
  assert.throws(() => scopes({ ...multi, roots: [b] }, true), /reconnect the drive/);
  assert.throws(() => scopes({ ...multi, roots: [path.join(a, "missing"), b] }), /access workspace folder 1 in VS Code Explorer/);
});

test("case aliases require the same real workspace, project, home and source", (t) => {
  const { env, scope, a, file } = workspace(t);
  createProject(a);
  const list = new ProjectList(path.join(env.storage, "projects.json"));
  list.add(a);
  const [project] = scopes({ ...env, chat: { id: "a", project: a } });
  const alias = path.join(path.dirname(a), "A");
  if (fs.existsSync(alias) && fs.realpathSync.native(alias) === fs.realpathSync.native(a)) {
    const root = a[0].toLowerCase() + a.slice(1);
    const [same] = scopes({ ...env, roots: [root], chat: { id: "a", project: alias, home: a.toUpperCase() } });
    assert.equal(same.key, project.key);
    assert.equal(same.binding, project.binding);
    assert.deepEqual(snapshot(same, file.toUpperCase(), 1), snapshot(project, file, 1));
    assert.equal(scopes({ ...env, chat: { home: root } })[0].key, scope.key);
  } else {
    fs.mkdirSync(alias);
    createProject(alias);
    assert.throws(() => scopes({ ...env, roots: [a, alias], chat: { project: alias } }));
    assert.throws(() => scopes({ ...env, roots: [a, alias], chat: { folder: ".", home: alias } }));
    assert.notEqual(scopes({ ...env, roots: [alias] })[0].key, scope.key);
    assert.throws(() => snapshot(scope, path.join(alias, "readme.md"), 1));
  }
});

test("export excludes the local database and sidecars before the file limit while keeping unrelated namesakes", async (t) => {
  const { exportGuard } = require("../src/export-guard.js");
  const { filesUnder } = require("../src/zip.js");
  const { store, scope, a, top } = workspace(t);
  store.save(scope, entry);
  const keep = path.join(a, "knowledge.sqlite");
  fs.writeFileSync(keep, "project data");
  for (const suffix of ["-wal", "-journal", "-shm"]) fs.writeFileSync(store.file + suffix, "private");
  const guard = await exportGuard(top, path.join(top, "output.zip"), path.dirname(store.file));
  const listed = await filesUnder(top, "", { limit: 2, exclude: guard.exclude });
  assert.equal(listed.tooMany, false);
  assert.deepEqual(listed.entries.filter((e) => e.name.includes("knowledge.sqlite")), [{ name: "a/knowledge.sqlite", file: keep }]);
});

test("fingerprints catch same-size edits, dirty files, deletion and changed links, without storing source text", (t) => {
  const { scope, file, a, b, store } = workspace(t);
  const linked = snapshot(scope, file, 2);
  assert.equal(linked.file, "readme.md");
  assert.equal(freshness(scope, linked), "Unchanged");
  assert.equal(freshness(scope, linked, [file]), "Unsaved edits");
  const saved = store.save(scope, { ...entry, source: linked });
  assert.doesNotMatch(JSON.stringify(store.read(scope, saved)), /first|second/);
  const mtime = fs.statSync(file).mtime;
  fs.writeFileSync(file, "first\nedited\n");
  fs.utimesSync(file, mtime, mtime);
  assert.equal(freshness(scope, linked), "Changed");
  fs.writeFileSync(file, Buffer.from("# café\r\n# end\n", "latin1"));
  const decoded = snapshot(scope, file, 1, [], "# café\n# end\n");
  assert.throws(() => snapshot(scope, file, 1, [], "# stale\n# end\n"));
  fs.writeFileSync(file, "# café\r\n# end\n", "utf8");
  assert.equal(freshness(scope, decoded), "Changed");
  fs.unlinkSync(file);
  assert.equal(freshness(scope, linked), "Unavailable");
  fs.writeFileSync(path.join(b, "readme.md"), "first\nsecond\n");
  const dir = path.join(a, "sub");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "readme.md"), "first\nsecond\n");
  const sub = snapshot(scope, path.join(dir, "readme.md"), 2);
  fs.renameSync(dir, path.join(a, "old"));
  fs.symlinkSync(b, dir, "junction");
  assert.equal(freshness(scope, sub), "Unavailable");
  assert.throws(() => snapshot(scope, path.join(b, "readme.md"), 1));
  fs.linkSync(path.join(b, "readme.md"), file);
  assert.throws(() => snapshot(scope, file, 1));
  assert.throws(() => scopes({ roots: [a], chat: { folder: dir }, trusted: true, remote: false, storage: path.dirname(store.file) }));
  for (const name of ["../ab/readme.md", "..\\ab\\readme.md", "x:stream", ".env", "id_rsa", "x.pem", "/absolute", ".git/config"])
    assert.throws(() => store.save(scope, { ...entry, source: { ...linked, file: name } }));
});

test("stale edit, stale forget and cross-scope operations cannot overwrite or resurrect a note", (t) => {
  const { store, scope, env, b } = workspace(t);
  const other = new Knowledge(env.storage);
  const original = store.save(scope, entry);
  const copy = other.read(scope, original);
  const second = other.save(scope, { ...entry, kind: "Finding" });
  const edited = store.save(scope, { ...entry, text: "Second version" }, original);
  assert.throws(() => other.forget(scope, copy), /changed/);
  assert.throws(() => other.save(scope, entry, copy), /changed/);
  const [wrong] = scopes({ ...env, roots: [b] });
  assert.throws(() => other.forget(wrong, edited));
  assert.throws(() => other.save(wrong, entry, edited));
  assert.throws(() => other.read(wrong, edited));
  other.forget(scope, edited);
  assert.throws(() => store.save(scope, entry, edited), /forgotten/);
  assert.deepEqual(store.list(scope), [second]);
  assert.equal(fs.readFileSync(store.file).includes("Second version"), false);
});

test("bounded, plain, manually written notes only", (t) => {
  const { store, scope } = workspace(t);
  for (const text of ["Bearer tokens expire after an hour", "token = lexer token kind", "secret: none needed here", "one\ttwo"])
    assert.equal(problem(text), "");
  for (const text of ["", "\u202e", "x\nx", "x".repeat(2001), "password = example", "Bearer placeholder", "api_key: example"]) {
    assert.ok(problem(text));
    assert.throws(() => store.save(scope, { ...entry, text }));
  }
  assert.throws(() => store.save(scope, { ...entry, kind: "Rule" }));
  for (let i = 0; i < 100; i++) store.save(scope, entry);
  assert.throws(() => store.save(scope, entry), /100 notes/);
  assert.equal(store.list(scope).length, 100);
});

test("SQLite previews do not sample the body or link, and lock contention never drops a concurrent edit", (t) => {
  const { store, scope, file } = workspace(t);
  const saved = store.save(scope, { ...entry, source: snapshot(scope, file, 2) });
  const preview = sqliteOverview(store.file);
  assert.ok(preview);
  assert.match(preview, /bytes>/);
  assert.doesNotMatch(preview, /ordered|readme/);
  store.withDB((db) => {
    db.exec("BEGIN IMMEDIATE");
    try { assert.throws(() => store.forget(scope, saved), /busy/); }
    finally { db.exec("ROLLBACK"); }
  });
  assert.deepEqual(store.read(scope, saved), saved);
  store.withDB((db) => db.prepare("UPDATE notes SET data=?").run(Buffer.from(JSON.stringify({ ...entry, text: "Changed" }))));
  assert.throws(() => store.read(scope, saved), /Damaged/);
  const other = store.save(scope, entry);
  assert.deepEqual(store.list(scope), [other]);
  store.forget(scope, store.inspect(scope).damaged[0]);
  assert.deepEqual(store.inspect(scope).damaged, []);
  const broken = store.save(scope, entry);
  store.withDB((db) => db.prepare("UPDATE notes SET updated=9223372036854775807, rev=NULL WHERE id=?").run(broken.id));
  assert.deepEqual(store.list(scope), [other]);
  store.forget(scope, store.inspect(scope).damaged[0]);
  assert.deepEqual(store.inspect(scope), { notes: [other], damaged: [] });
});

test("nested workspace sources cannot cross the selected root", (t) => {
  const { env, a } = workspace(t);
  const child = path.join(a, "nested");
  fs.mkdirSync(child);
  const file = path.join(child, "code.js");
  fs.writeFileSync(file, "plain");
  const [outer, inner] = scopes({ ...env, roots: [a, child] });
  assert.throws(() => snapshot(outer, file, 1));
  assert.equal(snapshot(inner, file, 1).file, "code.js");
});

/** @param {import("node:test").TestContext} t */
function picker(t) {
  const ws = workspace(t);
  const { env, file } = ws;
  /** @type {any[]} */
  const responses = [], warnings = [], posted = [];
  const api = /** @type {any} */ ({
    env: {}, workspace: { isTrusted: true, textDocuments: [] },
    window: {
      showInputBox: async () => responses.shift(),
      showQuickPick: async (/** @type {any[]} */ items) => {
        const pick = responses.shift();
        return typeof pick === "function" ? pick(items) : items[pick];
      },
      showWarningMessage: async (/** @type {string} */ text, /** @type {any} */ options) => {
        warnings.push(text);
        if (options?.modal) return responses.shift();
      },
      showInformationMessage() {},
      activeTextEditor: { document: { uri: { scheme: "file", fsPath: file } }, selection: { active: { line: 1 } } },
    },
  });
  const panel = /** @type {any} */ ({
    context: { globalStorageUri: { fsPath: env.storage, scheme: "file" } },
    tools: { roots: () => env.roots }, chat: env.chat, syncChat() { return "same"; }, knowledgeRecipient() { return JSON.stringify({ model: "model-a" }); },
    isChatBusy() { return false; }, post() {}, view: { webview: { postMessage: (/** @type {any} */ m) => posted.push(m) } },
  });
  const ui = new KnowledgeUI(api, panel, () => {});
  return { ...ws, ui, api, panel, responses, warnings, posted };
}

const firstNote = (/** @type {any[]} */ rows) => rows.find(row => row.note);

test("local picker saves, previews, cancels, edits and forgets across chats without putting a body in webview state", async (t) => {
  const { ui, panel, responses, scope, store, posted } = picker(t);
  responses.push(0, entry.text, 1, undefined);
  await ui.open();
  assert.deepEqual(store.list(scope), []);
  responses.push(0, entry.text, 1, "Save");
  await ui.open();
  assert.equal(store.list(scope)[0].source?.line, 2);
  assert.equal(ui.pending.size, 0);
  panel.chat = { id: "other" };
  responses.push(firstNote, 1, "Attach");
  await ui.open();
  const ref = ui.pending.get("other");
  assert.ok(ref);
  await ui.preview(ref.chip.id);
  assert.doesNotMatch(JSON.stringify([posted, ref]), /ordered|readme/);
  assert.equal(ui.forSend("other", ref.chip.id).text, entry.text);
  panel.chat = { id: "a" };
  assert.throws(() => ui.forSend("other", ref.chip.id));
  responses.push(firstNote, 3, "Revised", 1, "Save");
  await ui.open();
  assert.equal(store.list(scope)[0].text, "Revised");
  assert.equal(store.list(scope)[0].source, null);
  assert.equal(ui.pending.size, 0);
  responses.push(firstNote, 3, "Forget");
  await ui.open();
  assert.deepEqual(store.list(scope), []);
});

test("Send rechecks consent, trust, policy, dirty editors, workspace, source bytes and another window's forget", async (t) => {
  const { ui, store, api, panel, responses, scope, file, env, b } = picker(t);
  const saved = store.save(scope, { ...entry, source: snapshot(scope, file, 2) });
  responses.push(firstNote, 1, "Attach");
  await ui.open();
  const ref = ui.pending.get("a");
  assert.ok(ref);
  const send = () => ui.forSend("a", ref.chip.id);
  assert.throws(() => ui.forSend("a", "forged"));
  ui.gate = () => { throw new Error("policy"); };
  assert.throws(send, /policy/);
  ui.gate = () => {};
  panel.isChatBusy = () => true;
  assert.throws(send, /finish/);
  panel.isChatBusy = () => false;
  api.workspace.isTrusted = false;
  assert.throws(send, /trusted/);
  api.workspace.isTrusted = true;
  env.roots.push(b);
  assert.throws(send, /changed/);
  env.roots.pop();
  api.workspace.textDocuments.push({ uri: api.window.activeTextEditor.document.uri, isDirty: true });
  assert.throws(send, /source/);
  api.workspace.textDocuments.length = 0;
  fs.writeFileSync(file, "updated");
  assert.throws(send, /source/);
  fs.writeFileSync(file, "first\nsecond\n");
  assert.equal(send().text, entry.text);
  store.forget(scope, saved);
  assert.throws(send, /forgotten/);
});

test("switching chats during the picker cancels without saving or exposing the other chat's notes", async (t) => {
  const { ui, panel, responses, warnings, scope, store } = picker(t);
  responses.push((/** @type {any[]} */ rows) => { panel.chat = { id: "b" }; return rows[0]; }, entry.text, 0, "Save");
  await ui.open();
  assert.deepEqual(store.list(scope), []);
  assert.match(warnings[0], /changed/);
});

test("a failed removal is reported and the stale on-disk listing cannot revive local access", (t) => {
  const { ui, panel, env, a } = picker(t);
  createProject(a);
  const projects = panel.projects = new ProjectList(path.join(env.storage, "projects.json"));
  projects.add(a);
  panel.chat.project = a;
  assert.ok(ui.choices().length);
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { throw new Error("busy"); };
    assert.throws(() => projects.remove(a), /save the project list/);
  } finally { fs.renameSync = rename; }
  assert.equal(new ProjectList(projects.file).has(a), true);
  assert.throws(() => ui.choices(), /changed/);
});

test("multi-root picker requires a choice and isolates notes even when both roots have the same filenames", async (t) => {
  const { ui, responses, store, env, b } = picker(t);
  env.roots.push(b);
  fs.writeFileSync(path.join(b, "readme.md"), "first\nsecond\n");
  const [aScope, bScope] = ui.choices();
  responses.push(undefined);
  await ui.open();
  assert.deepEqual(store.list(aScope), []);
  responses.push(1, 1, entry.text, 0, "Save");
  await ui.open();
  assert.equal(store.list(bScope)[0].kind, "Finding");
  assert.deepEqual(store.list(aScope), []);
  responses.push(1, firstNote, 1, "Attach");
  await ui.open();
  const ref = ui.pending.get("a");
  assert.ok(ref);
  assert.equal(ui.forSend("a", ref.chip.id).text, entry.text);
  env.roots.pop();
  assert.throws(() => ui.forSend("a", ref.chip.id), /changed/);
});
