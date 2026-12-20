// @ts-check
"use strict";
// Real panel, engine, serialized gateway requests and on-disk chat stores. Only
// the editor, rendered fixture, tool result and actual transport are synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));
const { png } = require("./png.js");
const { Engine, outbound, breakdown, tokenReport } = require("../src/engine.js");
const { GatewayError } = require("../src/gateway.js");
const { routeKey, digest } = require("../src/visual.js");
const { keepImage, imageUrl } = require("../src/images.js");

const editor = /** @type {any} */ ({
  workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get: (/** @type {any} */ _, /** @type {any} */ d) => d, inspect: () => ({}) }) },
  window: { showInformationMessage() {}, showWarningMessage: async () => "Edit" },
  commands: { executeCommand: async () => {} }, env: {},
  Uri: { file: (/** @type {string} */ fsPath) => ({ scheme: "file", fsPath }) },
});
/** @param {string} root */
function build(root) {
  const original = Module._load;
  Module._load = function (/** @type {string} */ name, /** @type {any[]} */ ...rest) {
    return name === "vscode" ? editor : original.call(this, name, ...rest);
  };
  try {
    return Object.assign({}, ...["panel", "tools", "store", "runs", "gateway", "preview-host"]
      .map(name => require(path.join(root, "src", name + ".js"))));
  } finally { Module._load = original; }
}
const current = build(path.join(__dirname, ".."));
const { VisualPreview } = require("../src/visual-preview.js");
const red = png(1024,768, () => [255,0,0]), green = png(1024,768, () => [0,255,0]);
const answer = { content: "Done", calls: [], finishReason: "stop" };
const edit = { content: "", calls: [{ id: "w", name: "write_file", arguments: '{"path":"card.html","content":"green"}' }] };
/** @param {Buffer} bytes */
function url(bytes) { return "data:image/png;base64," + bytes.toString("base64"); }
/** @param {any} payload */
function images(payload) {
  return payload.messages.flatMap((/** @type {any} */ m) => Array.isArray(m.content)
    ? m.content.filter((/** @type {any} */ part) => part.image_url).map((/** @type {any} */ p) => p.image_url.url) : []);
}

/** @param {import("node:test").TestContext} t */
async function fixture(t) {
  // TEMP may use an 8.3 alias on Windows. Static Preview requires the original path.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "vt-"));
  t.after(() => { editor.workspace.textDocuments = []; fs.rmSync(dir, { recursive: true, force: true }); });
  const root = path.join(dir, "ws"), other = path.join(dir, "other");
  const p1 = path.join(root, "p1"), p2 = path.join(root, "p2");
  const full = path.join(other, "card.html");
  for (const d of [p1,p2,other]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(full, "red");
  editor.workspace.workspaceFolders = [root,other].map(f => ({ uri: editor.Uri.file(f) }));
  const initial = Object.assign(Engine.newChat(), { model: "model-a", titleSource: "user", project: p1, folder: "p1" });
  /** @param {any} [version] */
  function open(version = current, first = false, model = "model-b") {
    const store = new version.ChatStore(dir);
    const chat = first ? initial : store.load(initial.id);
    assert.ok(chat);
    chat.model = model;
    const endpoint = "https://example.invalid/" + model + "/chat/completions";
    const client = new version.GatewayClient({ endpoint, apiKey: "" });
    const requests = /** @type {any[]} */ ([]), writes = /** @type {any[]} */ ([]), events = /** @type {any[]} */ ([]);
    const tools = Object.assign(Object.create(version.WorkspaceTools.prototype), { scratchPath: () => "", _pendingProblems: new Map(), forChat() { return this; } });
    const panel = Object.assign(Object.create(version.SolderPanel.prototype), {
      chat, store, tools, context: { globalStorageUri: { fsPath: dir } },
      knowledge: { pending: new Map() }, childRuns: new Map(),
      draftReceipts: new Map(), submitting: new Set(),
      models: [{ id: model, route: routeKey(endpoint, model), vision: true }],
      projects: { has: (/** @type {string} */ f) => [p1,p2].includes(f) },
      runs: new version.RunRegistry({ maxRuns: 2 }), drafts: new Map(), errors: new Map(), unreadChats: new Map(), awayDone: [],
      view: { webview: { postMessage: (/** @type {any} */ msg) => writes.push(msg) } },
      post() {}, focusInput() {}, settings: () => ({ model, maxRounds: 6, compactAt: 100000 }), client: () => client,
      scratchNoteFor: () => "", onEvent: (/** @type {any} */ event) => events.push(event), preview: new version.PreviewHost(),
      response: async () => answer,
    });
    client._request = async () => { throw new Error("unexpected transport"); };
    client._wholeOnce = client._streamOnce = async (/** @type {Buffer} */ body) => {
      requests.push(JSON.parse(body.toString("utf8")));
      return panel.response(requests.length);
    };
    panel.host = (/** @type {any} */ run) => {
      const host = version.SolderPanel.prototype.host.call(panel, run);
      host.systemPrompt = async () => "system";
      host.needsApproval = () => null;
      host.approvalStamp = () => "";
      host.runTool = async (/** @type {string} */ name) => {
        if (name === "read_file") return { output: "card", summary: "read" };
        fs.writeFileSync(full, "green");
        return { output: "ok", summary: "saved", change: { path: full, after: current.savedTextHash("green") } };
      };
      return host;
    };
    panel.executeRun = (/** @type {any} */ run, /** @type {any} */ cb) =>
      panel.pending = version.SolderPanel.prototype.executeRun.call(panel, run, cb);
    panel.useChat(chat);
    let sequence = 0;
    const fields = () => ({ type: "send", text: "check", chatId: chat.id, draftId: "d" + ++sequence,
      visualIds: panel.attachments.filter((/** @type {any} */ a) => a.visual).map((/** @type {any} */ a) => a.id) });
    const send = async (/** @type {any} */ msg = fields()) => { await panel.onMessage(msg); await panel.pending; };
    return { panel, chat, client, requests, writes, events, fields, send };
  }
  const f = open(current, true, "model-a");
  let n = 0;
  const view = new VisualPreview(f.panel, full, () => String(++n), 10);
  f.panel.preview.visual = view;
  view.panel = /** @type {any} */ ({ visible: true, webview: {
    set html(/** @type {string} */ value) {
      const token = view.frame?.token;
      const bytes = fs.readFileSync(full,"utf8") === "green" ? green : red;
      queueMicrotask(() => view.receive({ type: "frame", token, url: url(bytes) }));
    },
  } });
  await view.render(view.source());
  const consents = /** @type {boolean[]} */ ([]);
  view.consent = async (_, known) => { consents.push(known); return true; };
  const stage = async (/** @type {any} */ msg = { type: "inspect" }) => view.stage(/** @type {any} */ (view.frame), msg);
  return { ...f, view, full, dir, p2, stage, open, consents };
}

const versions = [{ label: "current build", version: current }];
// Optional cross-version rehearsal with a local, verified archive of the shipped build.
if (process.env.SOLDER_VISUAL_BASE) versions.push({ label: "previous build", version: build(process.env.SOLDER_VISUAL_BASE) });
for (const { label, version } of versions) {
  test("Preview frames never survive reopen, Edit and Send on " + label, async t => {
    const f = await fixture(t);
    f.panel.response = async (/** @type {number} */ i) => i === 1 ? edit : answer;
    await f.stage();
    await f.send();
    assert.equal(f.requests.length, 2, JSON.stringify(f.events.slice(-4)));
    assert.deepEqual(images(f.requests[1]), [url(red),url(green)]);
    assert.equal(f.view.urls.size, 0);
    assert.ok(!fs.existsSync(f.panel.imagesFolder()));
    const next = f.open(version);
    assert.equal(next.chat.messages.filter((/** @type {any} */ m) => m.meta?.visualFrame).length, 2);
    assert.doesNotMatch(JSON.stringify(next.chat.messages), /data:image|"(images|attachments|file)":/);
    await next.send();
    assert.deepEqual(images(next.requests[0]), []);
    await next.panel.changeMessage(true, 0);
    assert.equal(next.panel.attachments.length, 0);
    assert.equal(next.chat.messages.length, 0);
    await next.send();
    assert.deepEqual(images(next.requests[1]), []);
    const back = f.open();
    await back.send();
    assert.deepEqual(images(back.requests[0]), []);
  });

  for (const mode of ["changed", "oversize", "Stop", "close after edit"]) {
    test(label + " never replays rejected pixels after " + mode, async t => {
      const f = await fixture(t);
      await f.stage();
      if (mode === "oversize") f.client.maxResponseBytes = 10;
      if (mode === "close after edit") f.panel.response = async () => edit;
      f.client._waitCooldown = async () => {
        if (mode === "changed") fs.writeFileSync(f.full, "stale");
        if (mode === "Stop") await f.panel.onMessage({ type: "stop", chatId: f.chat.id });
        if (mode === "close after edit" && f.requests.length) f.view.dispose();
      };
      await f.send();
      assert.equal(f.requests.length, mode === "close after edit" ? 1 : 0);
      assert.equal(f.view.urls.size, 0);
      const next = f.open(version, false, "model-a");
      assert.equal(next.chat.messages[0].meta.typed, "check");
      if (mode === "close after edit") {
        assert.equal(next.chat.messages.at(-1).meta.visualFrame.visual, true);
        assert.equal(next.chat.messages.at(-2).meta.change.path, f.full);
      }
      await next.send({ type: "resume" });
      await next.send();
      assert.equal(next.requests.length, 2);
      assert.ok(next.requests.every(r => images(r).length === 0));
    });
  }
}

test("valid reattachment repairs substituted ordinary bytes and actually sends the original", async t => {
  const { panel, send, requests } = await fixture(t);
  const folder = panel.imagesFolder();
  const { file } = keepImage(folder, green);
  fs.writeFileSync(path.join(folder, file), red);
  assert.equal(imageUrl(folder, file), null);
  panel.attachImage(url(green));
  assert.equal(panel.attachments.length, 1);
  assert.equal(panel.attachments[0].file, file);
  assert.deepEqual(fs.readFileSync(path.join(folder, file)), green);
  await send();
  assert.deepEqual(images(requests[0]), [url(green)]);
  // Reattachment verifies the file even with a warm URL. It never writes
  // through an alias to some other file in the process of repairing it.
  const alias = path.join(folder, "other.png");
  fs.linkSync(path.join(folder, file), alias);
  fs.writeFileSync(alias, red);
  panel.attachImage(url(green));
  assert.deepEqual(fs.readFileSync(alias), red);
  assert.deepEqual(fs.readFileSync(path.join(folder, file)), green);
  assert.equal(fs.readdirSync(folder).length, 2);
});

test("a failed ordinary image repair leaves the existing entry alone and adds no chip", async t => {
  const { panel } = await fixture(t);
  const folder = panel.imagesFolder();
  const { file } = keepImage(folder, green);
  fs.writeFileSync(path.join(folder, file), red);
  const warnings = /** @type {string[]} */ ([]);
  const notice = editor.window.showInformationMessage;
  editor.window.showInformationMessage = (/** @type {string} */ message) => warnings.push(message);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("storage busy"); });
  try { panel.attachImage(url(green)); }
  finally { editor.window.showInformationMessage = notice; rename.mock.restore(); }
  assert.equal(panel.attachments.length, 0);
  assert.match(warnings[0], /storage busy/);
  assert.deepEqual(fs.readdirSync(folder), [file]);
  assert.deepEqual(fs.readFileSync(path.join(folder, file)), red);
  assert.equal(imageUrl(folder, file), null);
});

test("a real ordinary image still survives Edit and reopen, a substituted file does not", async t => {
  const f = await fixture(t);
  f.panel.attachImage(url(red));
  await f.send();
  const next = f.open();
  await next.send();
  assert.deepEqual(images(next.requests[0]), [url(red)]);
  await next.panel.changeMessage(true, 0);
  assert.equal(next.panel.attachments[0].kind, "image");
  const folder = f.panel.imagesFolder(), kept = keepImage(folder, green);
  fs.writeFileSync(path.join(folder, kept.file), red);
  assert.equal(imageUrl(folder, kept.file), null);
  fs.writeFileSync(path.join(folder, kept.file), Buffer.alloc(6_000_000));
  assert.equal(imageUrl(folder, kept.file), null);
});

test("project move, refreshed same-id history and stale consent reject before Send", async t => {
  const f = await fixture(t);
  await f.stage();
  const queued = f.fields();
  await f.panel.moveChatToProject(f.chat.id, f.p2);
  assert.equal(f.chat.project, f.p2);
  assert.equal(f.view.grant, null);
  await f.send(queued);
  assert.equal(f.writes.at(-1).accepted, false);
  assert.equal(f.requests.length, 0);

  f.chat.messages.push({ role: "user", content: "previous" });
  await f.panel.store.save(f.chat);
  await f.stage();
  const fields = f.fields();
  const other = f.open(current, false, "model-a");
  other.chat.messages.push({ role: "assistant", content: "unseen" });
  await other.panel.store.save(other.chat);
  assert.equal(f.panel.store.atKnownRevision(f.chat.id), false);
  await f.send(fields);
  assert.equal(f.writes.at(-1).accepted, false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.chat.messages.at(-1).content, "unseen");
  f.view.consent = async () => { f.chat.folder = "elsewhere"; return true; };
  await assert.rejects(f.stage(), /changed/);
  assert.equal(f.panel.attachments.length, 0);
});

for (const step of [1, 2]) {
  for (const change of ["stable", "support", "scope", "endpoint", "stop", "removed", "disk", "revision", "other save"]) {
    if (step === 2 && change !== "removed" && change !== "stable") continue;
    test("a late title during inspection request " + step + ": " + change, { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const { panel, chat } = f;
      chat.titleSource = "auto";
      chat.messages.push({ role: "user", content: "earlier" }, { role: "assistant", content: "ok" });
      await panel.store.save(chat);
      // Resolve an earlier turn's real automatic title at the request boundary.
      const earlier = panel.createEngine(null);
      const title = Promise.withResolvers(), started = Promise.withResolvers();
      earlier.client.reply = () => title.promise;
      const update = earlier.host.updateTitle;
      /** @type {Promise<void> | undefined} */
      let naming, other;
      earlier.host.updateTitle = (/** @type {any[]} */ ...args) => {
        naming = update(...args);
        started.resolve();
        return naming;
      };
      earlier._title(chat);
      const reply = panel.replyFor.bind(panel);
      let checks = 0;
      panel.replyFor = async (/** @type {any} */ run, /** @type {any} */ request) => {
        if (request.visualTurn && ++checks === step) {
          title.resolve({ content: "Earlier heading", usage: { total_tokens: 17 } });
          await started.promise;
        }
        return reply(run, request);
      };
      let reached = false, changedDisk = false;
      f.client._waitCooldown = async () => {
        if (f.requests.length + 1 !== step) return;
        reached = true;
        switch (change) {
          case "support": panel.models[0].vision = false; break;
          case "scope": chat.project = f.p2; break;
          case "endpoint": panel.client = () => ({ endpoint: f.client.endpoint + "/new" }); break;
          case "stop": await panel.onMessage({ type: "stop", chatId: chat.id }); break;
          case "removed":
            // During a tool batch the UI refuses Delete. Simulate an external unlink there.
            if (step === 1) panel.store.remove(chat.id);
            else fs.unlinkSync(panel.store.file(chat.id));
            changedDisk = !panel.store.atKnownRevision(chat.id);
            break;
          case "revision": chat.messages.push({ role: "user", content: "new turn" }); break;
          case "disk": {
            const stored = JSON.parse(panel.store.text(chat.id));
            stored.pinned = true;
            fs.writeFileSync(panel.store.file(chat.id), JSON.stringify(stored));
            changedDisk = !panel.store.atKnownRevision(chat.id);
            break;
          }
          case "other save":
            chat.pinned = true;
            other = panel.store.save(chat);
            changedDisk = panel.store.saving.has(chat.id);
            break;
        }
      };
      panel.response = async (/** @type {number} */ i) => i === 1 ? edit : answer;
      await f.stage();
      await f.send();
      assert.ok(naming);
      await naming;
      await other;
      assert.ok(reached);
      assert.equal(f.requests.length, change === "stable" ? 2 : step - 1);
      assert.equal(f.view.urls.size, 0);
      const disk = new current.ChatStore(f.dir).load(chat.id);
      if (["removed", "disk", "other save"].includes(change)) assert.ok(changedDisk);
      if (change === "removed" && step === 1) assert.equal(disk, null);
      if (change !== "stable") return;
      assert.equal(disk.title, "Earlier heading");
      assert.equal(disk.usage.tokens, 17);
      assert.equal(disk.usage.side, 17);
      assert.deepEqual(images(f.requests[0]), [url(red)]);
      assert.deepEqual(images(f.requests[1]), [url(red), url(green)]);
      assert.doesNotMatch(JSON.stringify(disk), /data:image/);
    });
  }
}

test("known support lost after consent or before Send needs an explicit unknown confirmation", async t => {
  const f = await fixture(t);
  const consent = f.view.consent;
  f.view.consent = async () => { delete f.panel.models[0].vision; return true; };
  await assert.rejects(f.stage());
  f.panel.models[0].vision = true;
  f.view.consent = consent;
  await f.stage();
  const stale = f.fields();
  delete f.panel.models[0].vision;
  await f.send(stale);
  assert.equal(f.writes.at(-1).accepted, false);
  await f.stage();
  assert.deepEqual(f.consents, [true, false]);
  assert.equal(f.panel.attachments.length, 1);
  await f.send(stale);
  assert.equal(f.requests.length, 0);
  await f.send({ ...stale, draftId: "stale-again" });
  assert.equal(f.requests.length, 0);
  await f.send();
  assert.deepEqual(images(f.requests[0]), [url(red)]);
});

for (const change of ["stable", "unknown", "denied", "endpoint", "model", "filter", "lock", "Assist", "project", "history", "disk", "trust"]) {
  test("revalidate after cooldown on every 503 retry, " + change, async t => {
    const f = await fixture(t);
    t.after(() => { editor.workspace.isTrusted = true; });
    f.panel.response = async (/** @type {number} */ n) => {
      if (n === 1) throw Object.assign(new GatewayError("busy", { status: 503, transient: true }), { retryAfterMs: 0 });
      return answer;
    };
    f.client._waitCooldown = async () => {
      if (!f.requests.length) return;
      switch (change) {
        case "unknown": delete f.panel.models[0].vision; break;
        case "denied": f.panel.models[0].vision = false; break;
        case "endpoint": f.panel.client = () => ({ endpoint: f.client.endpoint + "/new" }); break;
        case "model": f.chat.model = "model-b"; break;
        case "filter": f.panel.settings = () => ({ modelAllowed: () => false }); break;
        case "lock": f.panel.settings = () => ({ modelLocked: true, model: "model-b" }); break;
        case "Assist": f.panel.onAssistModel = () => true; break;
        case "project": f.chat.project = f.p2; break;
        case "history": f.chat.messages.push({ role: "user", content: "extra" }); break;
        case "disk": {
          const next = f.open(current, false, "model-a");
          next.chat.messages.push({ role: "user", content: "extra" });
          await next.panel.store.save(next.chat);
          break;
        }
        case "trust": editor.workspace.isTrusted = false; break;
      }
    };
    await f.stage();
    await f.send();
    assert.equal(f.requests.length, change === "stable" ? 2 : 1);
    if (change === "stable") assert.deepEqual(f.requests[0], f.requests[1]);
    assert.equal(f.view.urls.size, 0);
  });
}

test("a reset with uncertain billing is not retried with Preview or ordinary images", async t => {
  for (const ordinary of [false, true]) {
    const f = await fixture(t);
    if (ordinary) f.panel.attachImage(url(red)); else await f.stage();
    f.panel.response = async () => { throw new GatewayError("reset", { uncertain: true, transient: true }); };
    await f.send();
    assert.equal(f.requests.length, 1);
  }
});

test("one corrective note after a confirmed empty reply keeps all parts and checks authorization again", async t => {
  for (const revoked of [false,true]) {
    const f = await fixture(t);
    f.panel.response = async (/** @type {number} */ n) => {
      if (n === 1) return edit;
      if (revoked) delete f.panel.models[0].vision;
      throw Object.assign(new GatewayError("empty", { uncertain: true, transient: true }), { empty: true });
    };
    await f.stage();
    await f.send();
    assert.equal(f.requests.length, revoked ? 2 : 3);
    if (!revoked) {
      assert.deepEqual(images(f.requests[2]), [url(red),url(green)]);
      assert.ok(f.requests[2].messages.at(-1).content[0].text.length > f.requests[1].messages.at(-1).content[0].text.length);
    }
  }
});

test("only a completed visual turn on an uncached later request drops prior call signatures", () => {
  const chat = Engine.newChat();
  const call = { id: "a", type: "function", function: { name: "write_file", arguments: "{}" }, extra_content: { signature: "signed" } };
  chat.messages.push({ role: "user", content: "first" }, { role: "assistant", content: "", tool_calls: [call] },
    { role: "tool", tool_call_id: "a", content: "ok" },
    { role: "user", content: "frame", meta: { auto: true, resume: true, visualFrame: { visual: true, name: "card #2" } } });
  const signature = (cacheDiscount = "off") => outbound(chat, "system", () => null, { cacheDiscount })[2].tool_calls[0].extra_content;
  assert.ok(signature());
  chat.messages.push({ role: "user", content: "next" });
  assert.ok(signature());
  chat.messages.splice(-1, 0, { role: "assistant", content: "done" });
  assert.equal(signature(), undefined);
  assert.ok(signature("on"));
  chat.messages[4].meta = { incomplete: true };
  assert.ok(signature());
  delete chat.messages[4].meta;
  delete chat.messages[3].meta.visualFrame;
  assert.ok(signature());
});

test("model switch revokes the chip, new image attachments cannot invalidate an inspection", async t => {
  const f = await fixture(t);
  await f.stage();
  f.panel.attachImage(url(green));
  const file = path.join(f.dir, "image.png");
  fs.writeFileSync(file, green);
  await f.panel.attachFiles([editor.Uri.file(file)]);
  assert.equal(f.panel.attachments.length, 1);
  f.panel.models.push({ id: "model-b", vision: true, route: routeKey(f.client.endpoint,"model-b") });
  f.panel.confirmSwitch = async () => true;
  await f.panel.onMessage({ type: "model", id: "model-b" });
  assert.equal(f.view.grant, null);
  assert.equal(f.panel.attachments.length, 0);
  await f.stage();
  f.panel.removeAttachment(f.panel.attachments[0].id);
  assert.equal(f.view.grant, null);
  f.panel.attachImage(url(green));
  await assert.rejects(f.stage(), /Remove other images/);
  assert.equal(f.panel.attachments.length, 1);
});

test("command, hidden chip, wrong chat and indirect actions cannot spend a draft grant", async t => {
  const f = await fixture(t);
  await f.stage({ type: "draft", text: "here" });
  for (const fields of [{ visualIds: [] }, { chatId: "other" }, { type: "command", name: "plan", arg: "test", visualIds: [] },
    { type: "command", name: "review", arg: "fork" }]) {
    await f.send({ ...f.fields(), ...fields });
    assert.equal(f.writes.at(-1).accepted, false);
  }
  await f.panel.command("plan", "legacy");
  assert.equal(f.writes.at(-1).text, "/plan legacy");
  await f.send({ type: "send", text: "legacy" });
  assert.equal(f.writes.at(-1).text, "legacy");
  const limit = f.panel.inlineLimit;
  f.panel.inlineLimit = () => 2;
  await f.send();
  assert.equal(f.writes.at(-1).accepted, false);
  assert.equal(f.panel.attachments[0].kind, "paste");
  assert.ok(!fs.existsSync(f.panel.pastesFolder()));
  f.panel.inlineLimit = limit;
  assert.equal(f.requests.length, 0);
  await f.send({ ...f.fields(), type: "command", name: "review" });
  assert.equal(f.writes.at(-1).accepted, true);
  assert.equal(f.chat.messages[0].meta.readOnlyTurn, true);
  assert.match(f.chat.messages[0].content, /here/);
});

test("Live selection must match the rendered saved source before and after requesting text", async t => {
  const f = await fixture(t);
  const host = f.panel.preview;
  host.currentFile = () => f.full;
  host.selection = async () => ({ current: () => true, text: "unsaved" });
  host.renderedHash = digest("unsaved");
  await f.panel.addPreviewSelection();
  assert.equal(f.panel.attachments.length, 0);
  host.renderedHash = digest("red");
  editor.workspace.textDocuments = [{ isDirty: true, uri: editor.Uri.file(f.full) }];
  await f.panel.addPreviewSelection();
  assert.equal(f.panel.attachments.length, 0);
  editor.workspace.textDocuments = [];
  host.selection = async () => {
    fs.writeFileSync(f.full, "green");
    return { current: () => true, text: "red" };
  };
  await f.panel.addPreviewSelection();
  assert.equal(f.panel.attachments.length, 0);
});

test("only ordinary available history competes with active frames for the image budget", async t => {
  const f = await fixture(t);
  const kept = keepImage(f.panel.imagesFolder(), Buffer.concat([red, Buffer.alloc(975000)]));
  const history = Array.from({ length: 5 }, () => ({ ...kept, route: "elsewhere" }));
  f.chat.messages.push({ role: "user", content: "earlier", meta: { images: history } });
  f.view.budget(red.length);
  assert.deepEqual(images({ messages: outbound(f.chat, "system", f.panel.host({}).imageUrl) }), []);
  for (const item of history) delete /** @type {any} */ (item).route;
  assert.throws(() => f.view.budget(red.length), /Too many/);
});

for (const earlier of [false, true]) {
  test("Edit during navigation restores only the source chat, earlier history " + earlier, async t => {
    const f = await fixture(t);
    const { panel, chat, writes } = f;
    if (earlier) await f.send();
    panel.attachImage(url(green));
    await f.send({ ...f.fields(), text: "original question" });
    const index = earlier ? 2 : 0;
    assert.equal(chat.messages[index].meta.attachments.length, 1);
    panel.attachPaste("draft already here");
    await f.stage();
    const stale = f.fields();
    const saving = panel.changeMessage(true, index);
    await panel.onMessage({ type: "new" });
    const other = panel.chat, folder = panel.tools.folder;
    panel.attachPaste("new chat");
    await saving;
    assert.equal(panel.chat, other);
    assert.equal(panel.tools.folder, folder);
    assert.notEqual(folder, chat.folder);
    assert.equal(panel.attachments.length, 1);
    assert.equal(panel.attachments[0].text, "new chat");
    assert.equal(chat.messages.length, index);
    assert.ok(panel.allScopedChats().some((/** @type {any} */ entry) => entry.id === chat.id));
    assert.deepEqual(panel.drafts.get(chat.id).map((/** @type {any} */ a) => a.kind), ["image", "paste"]);
    assert.ok(!f.view.grant && !f.view.urls.size);
    const handoff = writes.find(m => m.type === "editText");
    assert.equal(handoff.chatId, chat.id);
    assert.equal(handoff.text, "original question");
    assert.ok(handoff.receipt);
    panel.replayDraftReplies();
    assert.deepEqual(writes.at(-1), handoff);
    await panel.onMessage({ type: "draftReceived", receipt: handoff.receipt, chatId: other.id });
    assert.equal(panel.draftReplies.size, 1);
    await panel.onMessage({ type: "draftReceived", receipt: handoff.receipt, chatId: chat.id });
    assert.equal(panel.draftReplies.size, 0);
    if (!earlier) panel.store._cacheDelete(chat.id);
    await panel.onMessage({ type: "open", id: chat.id });
    assert.equal(panel.chat.id, chat.id);
    assert.equal(panel.attachments[1].text, "draft already here");
    assert.equal(imageUrl(panel.imagesFolder(), panel.attachments[0].file), url(green));
    await f.send(stale);
    assert.equal(writes.at(-1).accepted, false);
    await f.send();
    assert.deepEqual(images(f.requests.at(-1)), [url(green)]);
    assert.ok(!panel.draftChats?.has(chat.id));
  });

  test("Edit save failure leaves the source turn intact and active tools alone, earlier history " + earlier, async t => {
    const f = await fixture(t);
    const { panel, chat, writes } = f;
    if (earlier) await f.send();
    panel.attachImage(url(green));
    await f.send();
    await f.stage();
    const previous = JSON.stringify(chat);
    const save = panel.store.settle;
    panel.store.settle = async () => { throw new Error("simulated save failure"); };
    const saving = panel.changeMessage(true, earlier ? 2 : 0);
    await panel.onMessage({ type: "new" });
    const folder = panel.tools.folder;
    await assert.rejects(saving, /simulated save failure/);
    panel.store.settle = save;
    assert.equal(panel.tools.folder, folder);
    assert.equal(JSON.stringify(chat), previous);
    assert.equal(panel.store.load(chat.id).messages.length, earlier ? 4 : 2);
    assert.equal(f.open().chat.messages.at(-2).meta.attachments[0].kind, "image");
    assert.ok(!writes.some(m => m.type === "editText"));
    assert.ok(!f.view.grant && !f.view.urls.size);
    assert.equal(panel.attachments.length, 0);
  });
}

/** Valid, incompressible test images that fit alone but not together. @param {number} seed */
function noisyImage(seed) {
  return png(1024, 915, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return [seed >>> 24, seed >>> 16 & 255, seed >>> 8 & 255];
  });
}

test("Edit refuses oversized image merges before changing history or the draft", async t => {
  const { panel, chat, dir, requests, writes, send, open } = await fixture(t);
  const notice = t.mock.method(editor.window, "showInformationMessage");
  const original = path.join(dir, "original.png"), later = path.join(dir, "later.png");
  fs.writeFileSync(original, noisyImage(1));
  fs.writeFileSync(later, noisyImage(2));
  await panel.attachFiles([editor.Uri.file(original)]);
  await send();
  await panel.attachFiles([editor.Uri.file(later)]);
  panel.attachPaste("existing draft");
  const before = JSON.stringify(chat.messages), chips = JSON.stringify(panel.attachments);
  assert.ok(chat.messages[0].meta.attachments[0].bytes + panel.attachments[0].bytes > 5_000_000);
  await panel.onMessage({ type: "editMessage", chatId: chat.id, index: 0, itemsKey: panel.itemsKey(chat) });
  assert.equal(JSON.stringify(chat.messages), before);
  assert.equal(JSON.stringify(open().chat.messages), before);
  assert.equal(JSON.stringify(panel.attachments), chips);
  chat.messages[0].meta.attachments[0].bytes = 1; // stale metadata cannot bypass the limit
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages.length, 2);
  assert.equal(JSON.stringify(panel.attachments), chips);
  panel.attachments[0].bytes = 1;
  const staleChips = JSON.stringify(panel.attachments);
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages.length, 2);
  assert.equal(JSON.stringify(panel.attachments), staleChips);
  assert.ok(!writes.some(m => m.type === "editText"));
  assert.match(notice.mock.calls.at(-1).arguments[0], /images.*too large/);
  assert.equal(requests.length, 1);
});

test("Edit leaves unavailable images in history and the current draft intact", async t => {
  const { panel, chat, writes } = await fixture(t);
  const notice = t.mock.method(editor.window, "showInformationMessage");
  const image = keepImage(panel.imagesFolder(), green);
  chat.messages.push({ role: "user", content: "question", meta: { attachments: [{ ...image, kind: "image" }] } });
  await panel.store.save(chat);
  fs.unlinkSync(path.join(panel.imagesFolder(), image.file));
  panel.attachPaste("draft");
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages[0].content, "question");
  assert.equal(panel.attachments.length, 1);
  assert.equal(panel.attachments[0].text, "draft");
  assert.ok(!writes.some(m => m.type === "editText"));
  assert.match(notice.mock.calls.at(-1).arguments[0], /unavailable/);
});

test("Edit keeps the newer copy of duplicate files before counting chips and sends each image once", async t => {
  const { panel, chat, dir, requests, send } = await fixture(t);
  const first = path.join(dir, "first.png"), same = path.join(dir, "same.png"), text = path.join(dir, "sample.txt");
  fs.writeFileSync(first, green);
  fs.writeFileSync(same, green);
  fs.writeFileSync(text, "earlier");
  await panel.attachFiles([editor.Uri.file(first), editor.Uri.file(text)]);
  await send();
  fs.writeFileSync(text, "latest");
  await panel.attachFiles([editor.Uri.file(same), editor.Uri.file(text)]);
  for (let i = 0; i < 8; i++) panel.attachPaste("draft " + i);
  const before = JSON.stringify(panel.attachments);
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages.length, 0);
  assert.equal(JSON.stringify(panel.attachments), before);
  assert.equal(panel.attachments[1].text, "latest");
  await send();
  assert.deepEqual(images(requests.at(-1)), [url(green)]);
  assert.equal(chat.messages[0].meta.images.length, 1);
});

for (const fail of [false, true]) {
  test("a file picker settling during Edit sees the combined limit, save failure " + fail, async t => {
    const { panel, chat, dir, stage, view, requests, send, writes } = await fixture(t);
    const original = noisyImage(3);
    panel.attachImage(url(original));
    await send();
    panel.attachPaste("still here");
    await stage();
    const later = path.join(dir, "later.png"), small = path.join(dir, "small.png");
    fs.writeFileSync(later, noisyImage(4));
    fs.writeFileSync(small, green);
    const notice = t.mock.method(editor.window, "showInformationMessage");
    const picker = Promise.withResolvers();
    editor.window.showOpenDialog = () => picker.promise;
    t.after(() => { delete editor.window.showOpenDialog; });
    const files = panel.attachFiles();
    const gate = Promise.withResolvers();
    const save = panel.store.save.bind(panel.store);
    panel.store.save = async (/** @type {any[]} */ ...args) => {
      await gate.promise;
      if (fail) throw new Error("failed save");
      return save(...args);
    };
    const edited = panel.changeMessage(true, 0);
    picker.resolve([editor.Uri.file(later), editor.Uri.file(small)]);
    await files;
    gate.resolve();
    if (fail) await assert.rejects(edited, /failed save/);
    else await edited;
    assert.ok(!view.grant && !view.urls.size && !panel.attachments.some((/** @type {any} */ a) => a.visual));
    assert.equal(writes.some(m => m.type === "editText"), !fail);
    assert.equal(chat.messages.length, fail ? 2 : 0);
    assert.equal(panel.attachments.length, fail ? 2 : 3);
    assert.equal(panel.attachments.at(-2).text, "still here");
    assert.equal(panel.attachments.at(-1).name, "small.png");
    assert.match(notice.mock.calls.at(-1).arguments[0], /later.png.*too large/);
    assert.equal(requests.length, 1);
    if (!fail) {
      await send();
      assert.deepEqual(images(requests.at(-1)), [url(original), url(green)]);
    }
  });
}

for (const duplicate of [true, false]) {
  test("Edit refuses an unavailable draft image before deduplication, duplicate " + duplicate, async t => {
    const { panel, chat, send, writes, requests } = await fixture(t);
    panel.attachImage(url(green));
    await send();
    panel.attachImage(url(duplicate ? green : red), "draft.png");
    panel.attachPaste("keep");
    const folder = panel.imagesFolder();
    const file = path.join(folder, panel.attachments[0].file);
    if (duplicate) fs.unlinkSync(file);
    else fs.writeFileSync(file, green);
    for (let n = 0; n < 66; n++) imageUrl(folder, keepImage(folder, Buffer.concat([red, Buffer.of(n)])).file);
    const before = JSON.stringify([panel.attachments, chat.messages]);
    const notice = t.mock.method(editor.window, "showInformationMessage");
    await panel.changeMessage(true, 0);
    assert.equal(JSON.stringify([panel.attachments, chat.messages]), before);
    assert.equal(requests.length, 1);
    assert.ok(!writes.some(m => m.type === "editText"));
    assert.match(notice.mock.calls.at(-1).arguments[0], /draft.*unavailable/);
  });
}

for (const switchChat of [true, false]) {
  test("a picker confirming a reserved image survives Edit rollback, switch " + switchChat, async t => {
    const { panel, dir, chat, send, stage, view, requests } = await fixture(t);
    const bytes = switchChat ? noisyImage(5) : green;
    panel.attachImage(url(bytes), "saved.png");
    await send();
    panel.attachPaste("keep");
    await stage();
    const picked = path.join(dir, "picked.png");
    fs.writeFileSync(picked, bytes);
    const picker = Promise.withResolvers(), save = Promise.withResolvers();
    editor.window.showOpenDialog = () => picker.promise;
    t.after(() => { delete editor.window.showOpenDialog; });
    const files = panel.attachFiles();
    panel.store.save = () => save.promise;
    const editing = assert.rejects(panel.changeMessage(true, 0), /failed save/);
    if (switchChat) { await panel.onMessage({ type: "new" }); panel.attachPaste("other"); }
    picker.resolve([editor.Uri.file(picked)]);
    await files;
    save.reject(new Error("failed save"));
    await editing;
    if (switchChat) {
      assert.equal(panel.attachments.length, 1);
      assert.equal(panel.attachments[0].text, "other");
      await panel.onMessage({ type: "open", id: chat.id });
    }
    assert.equal(chat.messages.length, 2);
    assert.equal(panel.attachments.length, 2);
    assert.equal(panel.attachments[0].name, "picked.png");
    assert.equal(panel.attachments[1].text, "keep");
    assert.ok(!view.grant && !view.urls.size);
    assert.equal(requests.length, 1);
  });
}

test("stale Edit indices and switching during confirmation leave both chats untouched", async t => {
  const f = await fixture(t);
  await f.send();
  await f.send();
  await f.panel.onMessage({ type: "editMessage", index: 0, chatId: "different" });
  await f.panel.onMessage({ type: "editMessage", index: 0, chatId: f.chat.id, itemsKey: "obsolete" });
  assert.equal(f.chat.messages.length, 4);
  const edit = f.panel.changeMessage(true, 0);
  await f.panel.onMessage({ type: "new" });
  await edit;
  assert.equal(f.chat.messages.length, 4);
  assert.ok(!f.writes.some(m => m.type === "editText"));
});

test("26 completed inspections produce only text on cached Resume without buying a summary", async t => {
  const f = await fixture(t);
  const options = { cacheDiscount: "on", promptCaching: "on", maxRounds: 4, compactAt: 30000 };
  f.panel.settings = () => ({ ...options, model: "model-a" });
  for (let i = 0; i < 26; i++) {
    await f.stage();
    await f.send();
    assert.equal(f.requests.length, i + 1);
    assert.deepEqual(images(f.requests[i]), [url(red)]);
  }
  const past = f.chat.usage.by.images;
  assert.ok(past > 0, "the actual inspections counted toward historical usage");
  assert.equal(breakdown(f.chat, "system", [], options).images, 0);
  assert.deepEqual(images({ messages: outbound(f.chat, "system", undefined, options) }), []);
  const lines = tokenReport(f.chat, "system", [], options);
  const next = lines.findIndex(line => line.startsWith("The next request"));
  assert.ok(next > 0 && !lines.slice(next).some(line => line.trim().startsWith("images ")));
  await f.send({ type: "resume" });
  assert.equal(f.requests.length, 27);
  assert.deepEqual(images(f.requests[26]), []);
  assert.equal(f.chat.compaction?.through || 0, 0);
  assert.equal(f.chat.usage.by.images, past);
  assert.ok(!f.events.some(e => e.type === "compacting"));
});

test("a visual label costs exactly its missing notice unless its own marker resolves", () => {
  const chat = Engine.newChat();
  const marker = { visual: true, name: "card #1" };
  chat.messages.push({ role: "user", content: "look", meta: { visualFrame: marker } });
  const imageUrl = (/** @type {any} */ image) => image === marker ? url(red) : null;
  assert.ok(breakdown(chat, "s", [], { imageUrl }).images > 0);
  const expired = JSON.parse(JSON.stringify(chat));
  const text = outbound(expired, "s", imageUrl)[1].content;
  assert.equal(typeof text, "string");
  assert.match(text, /card #1/);
  for (const cacheDiscount of ["on", "off"]) {
    const report = breakdown(expired, "s", [], { cacheDiscount, imageUrl });
    assert.equal(report.images, 0);
    assert.equal(report.user, text.length);
  }
});

for (const visual of [true, false]) {
  for (const ending of ["length", "partial", "complete"]) {
    test((visual ? "mixed" : "ordinary") + " signed calls followed by " + ending, async t => {
      const f = await fixture(t);
      f.panel.settings = () => ({ model: "model-a", promptCaching: "off", cacheDiscount: "off", compactAt: 100000, maxRounds: 5 });
      if (visual) await f.stage();
      f.panel.response = async (/** @type {number} */ n) => {
        if (n <= 2) {
          const tool = n === 1 && visual ? edit.calls[0] : { name: "read_file", arguments: '{"path":"card.html"}' };
          return { content: "", calls: [{ ...tool, id: "call" + n, extra: { signature: "sig" + n } }] };
        }
        if (n === 3 && ending === "length") return { ...answer, content: "not finished", finishReason: "length" };
        if (n === 3 && ending === "partial") throw new GatewayError("interrupted", { partial: "part of the answer", uncertain: true });
        return answer;
      };
      await f.send();
      const signatures = (/** @type {any[]} */ messages) => messages.flatMap(m => m.tool_calls || []).map(c => c.extra_content?.signature);
      assert.equal(f.requests.length, 3);
      assert.deepEqual(signatures(f.requests[2].messages), ["sig1","sig2"]);
      assert.equal(images(f.requests[2]).length, visual ? 2 : 0);
      assert.equal(!!f.chat.messages.at(-1).meta?.incomplete, ending !== "complete");
      await f.send();
      assert.deepEqual(signatures(f.requests[3].messages), ending === "complete" ? [undefined,undefined] : ["sig1","sig2"]);
      for (const cacheDiscount of ["on","off"]) {
        const keep = cacheDiscount === "on" || ending !== "complete";
        const saved = f.open().chat;
        const history = outbound(saved, "s", () => null, { cacheDiscount });
        assert.deepEqual(signatures(history), keep ? ["sig1","sig2"] : [undefined,undefined]);
        assert.equal(breakdown(saved, "s", [], { cacheDiscount }).signatures, keep ? 2 * JSON.stringify({ signature: "sig1" }).length : 0);
      }
    });
  }
}
