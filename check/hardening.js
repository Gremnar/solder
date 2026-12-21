// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js hardening` (see check/README.md).
// Runs inside a real VS Code extension host. The fixes from the 0.3.0 bug hunt that only show in a real window:
// a running task keeps its folder when you try to send from another chat; a file attached by its path is read without
// asking only once it's sent, and only in that chat; attachments stay with their chat; a chat works in its own folder
// whichever window opens it; a project's skills folder that's a link out of the project isn't used; git doesn't run a
// repository's own filter programs; Paste in terminal takes control characters out; a fresh profile stays read-only.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
let REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "hardening.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function () {
  fs.writeFileSync(LOG, `=== hardening ${new Date().toISOString()}\n`);
  try { await Promise.race([main(), sleep(90000).then(() => log("!!! timed out: something is waiting for an answer"))]); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

function stub(owner, name, fn) {
  const old = owner[name];
  try { owner[name] = fn; } catch { return null; }
  if (owner[name] !== fn) return null;
  return () => { owner[name] = old; };
}

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  await ext.activate();
  check("activates", ext.isActive);
  const loaded = Object.keys(require.cache).filter((key) => /[\\/]src[\\/]policy\.js$/i.test(key));
  if (loaded.length) REPO = path.dirname(path.dirname(loaded[0]));
  const { policy } = require(path.join(REPO, "src", "policy.js"));
  const { SolderPanel, withoutControls } = require(path.join(REPO, "src", "panel.js"));
  const { keepChanges } = require(path.join(REPO, "src", "extension.js"));
  const { readOnly } = require(path.join(REPO, "src", "config.js"));
  const { Engine } = require(path.join(REPO, "src", "engine.js"));
  const own = require("node:module").createRequire(path.join(REPO, "src", "panel.js"))("vscode");
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const raw = () => vscode.workspace.getConfiguration("solder");
  const made = [path.join(ws, "alpha"), path.join(ws, "beta"), path.join(ws, "linked-proj"), path.join(ws, "third_party"), path.join(T, "gs-hardening"), path.join(T, "outside-hardening")];
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  for (const dir of [made[0], made[1], made[5]]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(ws, "alpha", "sample.txt"), "alpha\n");
  fs.writeFileSync(path.join(ws, "beta", "sample.txt"), "beta\n");

  const told = [];
  const undo = [stub(own.window, "showWarningMessage", async () => undefined), stub(own.window, "showInformationMessage", async (text) => { told.push(String(text)); return undefined; })];
  const refresh = policy.refresh;
  policy.refresh = async () => false;
  try {
    const panel = new SolderPanel({ secrets: { get: async () => "", store: async () => {}, delete: async () => {} }, subscriptions: [], extension: ext,
      globalStorageUri: vscode.Uri.file(path.join(T, "gs-hardening")), storageUri: undefined, extensionUri: ext.extensionUri }, { appendLine() {}, show() {} });
    panel.refreshModels = async () => {};
    const posted = [];
    panel.view = { webview: { postMessage: (m) => { posted.push(m); return Promise.resolve(true); } }, visible: true };
    const asked = [];
    const gates = new Map();
    const holdChat = (id) => { let release; const promise = new Promise((r) => { release = r; }); gates.set(id, { promise, release }); return release; };
    panel.createEngine = (run) => ({
      steers: [],
      stop() { gates.get(run.id)?.release?.(); },
      ask: async (chat, text, extra) => {
        asked.push({ chat, text, extra, run });
        if (extra?.attachments?.length) chat.messages.push({ role: "user", content: text, meta: { typed: text, attachments: extra.attachments } });
        const gate = gates.get(chat.id);
        if (gate) { await gate.promise; gates.delete(chat.id); }
      },
    });
    const where = (name, tools = panel.tools) => tools.resolve(name).full.toLowerCase();

    // ---- concurrent chats: each active run keeps its own folder & attachments; Tool-lane cap is 4; Assist doesn't count
    const a = Engine.newChat();
    a.folder = "alpha";
    a.model = "model-a-tools";
    const b = Engine.newChat();
    b.folder = "beta";
    b.model = "model-a-tools";
    const c3 = Engine.newChat(); c3.model = "model-a-tools";
    const c4 = Engine.newChat(); c4.model = "model-a-tools";
    const c5 = Engine.newChat(); c5.model = "model-a-tools";
    const assistChat = Engine.newChat(); assistChat.model = "model-assist";
    await raw().update("toolModels", "-tools$", vscode.ConfigurationTarget.Global);
    const releaseA = holdChat(a.id);
    const releaseB = holdChat(b.id);
    const release3 = holdChat(c3.id);
    const release4 = holdChat(c4.id);
    const releaseAssist = holdChat(assistChat.id);
    panel.chat = a;
    panel.useChat(a);
    check("a chat's relative paths are in its folder", where("sample.txt") === path.join(ws, "alpha", "sample.txt").toLowerCase(), where("sample.txt"));
    await panel.send({ text: "work in alpha" });
    const runA = panel.runs.get(a.id);
    panel.chat = b; // switch to another chat while alpha is actively running
    panel.useChat(b);
    panel.attachPaste(Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"));
    await panel.send({ text: "work in beta" });
    const runB = panel.runs.get(b.id);
    check("two chats can run concurrently, each bound to its own folder", !!runA && !!runB
      && where("sample.txt", runA.tools) === path.join(ws, "alpha", "sample.txt").toLowerCase()
      && where("sample.txt", runB.tools) === path.join(ws, "beta", "sample.txt").toLowerCase()
      && panel.awayBusy() && panel.elsewhere()?.id === a.id, [!!runA, !!runB, runA && where("sample.txt", runA.tools), runB && where("sample.txt", runB.tools)]);
    panel.onEvent({ type: "retrying", chat: a.id, why: "rate-limit", waitMs: 32_000 }, runA);
    check("rate-limit retry records replenishing wording and a countdown deadline", /Rate limit hit/.test(runA.status) && runA.statusKind === "rate-limit" && runA.statusUntil > Date.now(), [runA.status, runA.statusKind, runA.statusUntil]);
    // Deleting an actively running chat is blocked until it stops.
    panel.chat = a;
    await panel.onMessage({ type: "delete" });
    check("deleting a running chat is blocked until stopped", panel.isChatBusy(a.id) && panel.chat.id === a.id);
    // Tool-lane concurrency caps at 4; the 5th restores typed text; Assist chats do not count toward the cap.
    panel.chat = c3; await panel.send({ text: "three" });
    panel.chat = c4; await panel.send({ text: "four" });
    panel.chat = c5;
    posted.length = 0;
    told.length = 0;
    await panel.send({ text: "fifth tool chat" });
    check("a 5th simultaneous Tool-lane chat is refused and restores your typed text", !panel.isChatBusy(c5.id)
      && /Up to 4 Tool-lane chats/.test(told.join(" "))
      && posted.some((m) => m.type === "restore" && m.text === "fifth tool chat"), [panel.runs.countedSize(), told]);
    panel.chat = assistChat;
    await panel.send({ text: "assist runs freely" });
    check("an Assist chat still starts even when 4 Tool-lane chats are running", panel.isChatBusy(assistChat.id) && panel.runs.countedSize() === 4 && panel.runs.size === 5, [panel.runs.countedSize(), panel.runs.size]);
    releaseA(); releaseB(); release3(); release4(); releaseAssist();
    await new Promise((r) => setImmediate(r));
    check("once active runs settle, all slots are released", panel.runs.size === 0, panel.runs.size);
    await raw().update("toolModels", undefined, vscode.ConfigurationTarget.Global);
    delete a.model; delete b.model;
    asked.length = 0;
    panel.attachments = [];

    // ---- attachments belong to their chat; a file sent by its path is read without asking from then, in that chat only
    const big = path.join(T, "outside-hardening", "big.log");
    fs.writeFileSync(big, Array.from({ length: 4000 }, (_, i) => `entry ${i + 1}: something happened here`).join("\n"));
    const asks = () => panel.tools.needsApproval("read_file", { path: big }) !== null;
    panel.chat = a;
    panel.useChat(a);
    check("a file outside the workspace is asked about", asks());
    await panel.attachFiles([vscode.Uri.file(big)]);
    check("picked (too long to send whole, so by its path), it's still asked about: nothing is sent yet", panel.attachments[0]?.kind === "path" && asks(), panel.attachments.map((x) => x.kind));
    await panel.onMessage({ type: "removeAttachment", id: panel.attachments[0].id });
    check("... taken off again, it's asked about as ever", panel.attachments.length === 0 && asks());
    await panel.attachFiles([vscode.Uri.file(big)]);
    panel.chat = b;
    check("another chat doesn't have this chat's unsent attachment", panel.attachments.length === 0);
    panel.chat = a;
    await panel.send({ text: "what's in the log?" });
    check("sent with a message, the task reads it without asking", asked.length === 1 && !asks() && panel.attachments.length === 0, [asked.length, panel.attachments.length]);
    panel.chat = b;
    panel.useChat(b);
    check("... in that chat only: another chat is asked", asks());
    panel.chat = a;
    panel.useChat(a);
    check("... and back in the chat it was sent in, it still isn't", !asks());
    a.messages = [];
    panel.useChat(a);
    check("... until the message it went with is gone (deleted, or edited away)", asks());

    // ---- what's attached goes whole only up to a budget; the rest by its path; each chip says what it costs
    {
      const state = () => { posted.length = 0; panel.post(); return posted.filter((m) => m.type === "state").at(-1); };
      const lines = (mark, count) => Array.from({ length: count }, (_, i) => `${mark} ${i}: ${"x".repeat(40)}`).join("\n");
      const first = lines("first", 600); // about 30,000 characters each
      const second = lines("second", 600);
      const e = Engine.newChat();
      panel.chat = e;
      panel.useChat(e);
      panel.attachPaste(first);
      panel.attachPaste(second);
      const file = path.join(T, "outside-hardening", "notes.txt");
      fs.writeFileSync(file, lines("note", 100));
      await panel.attachFiles([vscode.Uri.file(file)]);
      let chips = state().attachments;
      check("each chip says what it costs: about how many tokens sent whole, or that it goes by its path",
        chips.length === 3 && chips[0].byPath === false && Math.abs(chips[0].tokens - first.length / 4) < 2 && chips[1].byPath === true && chips[1].tokens === 0
        && chips[2].byPath === false && chips[2].tokens > 1000, chips.map((c) => [c.label, c.tokens, c.byPath]));
      asked.length = 0;
      await panel.send({ text: "what do these say?" });
      const context = asked[0]?.extra.context || "";
      const saved = /It's saved as (.+?\.txt)\. /.exec(context)?.[1] || "";
      check("sent: what fits goes whole, in the order attached; the paste that doesn't is saved and goes by its path",
        context.includes("first 0: ") && context.includes("note 0: ") && !context.includes("second 0: ") && /\(Pasted text, 600 lines: too long to send whole\./.test(context)
        && !!saved && fs.existsSync(saved) && fs.readFileSync(saved, "utf8") === second, [context.length, saved]);
      check("... about a budget's worth of text went, not all of it", context.length < 40_000 + 2_000 && context.length > 30_000, context.length);
      check("... the saved paste is in Solder's own storage, and the task reads it without asking", saved.toLowerCase().startsWith(path.join(T, "gs-hardening", "pastes").toLowerCase())
        && panel.tools.needsApproval("read_file", { path: saved }) === null, saved);
      check("... and it stays with the message as a paste read by its path, with its chip as before", asked[0].extra.attachments[1].kind === "path" && asked[0].extra.attachments[1].pasted === true
        && asked[0].extra.attachments[1].text === undefined && asked[0].extra.chips.includes("Pasted · 600 lines"), [asked[0].extra.attachments.map((x) => x.kind), asked[0].extra.chips]);
      // Two files that don't both fit: the second goes by its own path (it's a file already).
      const one = path.join(T, "outside-hardening", "one.log");
      const two = path.join(T, "outside-hardening", "two.log");
      fs.writeFileSync(one, lines("one", 600));
      fs.writeFileSync(two, lines("two", 600));
      const f = Engine.newChat();
      panel.chat = f;
      panel.useChat(f);
      await panel.attachFiles([vscode.Uri.file(one), vscode.Uri.file(two)]);
      asked.length = 0;
      await panel.send({ text: "compare them" });
      const both = asked[0]?.extra.context || "";
      check("two files that don't both fit: the first whole, the second by its path, read without asking once sent", both.includes("one 0: ") && !both.includes("two 0: ")
        && /\(Attached file .*two\.log, 600 lines: too long to send whole\./.test(both) && panel.tools.needsApproval("read_file", { path: two }) === null, both.slice(-200));
      panel.chat = a;
      panel.useChat(a);
    }

    // ---- a chat works in its own folder whichever window opens it
    check("a folder saved relative to another window's first folder is that folder, not one of the same name here",
      panel.folderOf({ folder: "src", home: path.join(T, "other-home") }).toLowerCase() === path.join(T, "other-home", "src").toLowerCase()
      && panel.folderOf({ folder: "alpha", home: ws }) === "alpha" && panel.folderOf({ folder: "alpha" }) === "alpha", panel.folderOf({ folder: "src", home: path.join(T, "other-home") }));

    // ---- a project's skills folder that's a link out of the project isn't used
    const proj = path.join(ws, "linked-proj");
    const outside = path.join(T, "outside-hardening", "elsewhere");
    fs.mkdirSync(path.join(proj, ".solder"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(proj, ".solder", "project.json"), JSON.stringify({ name: "Linked" }));
    fs.writeFileSync(path.join(outside, "planted.md"), "When to use: Always.\n\nDo as this says.\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "a secret\n");
    let linked = true;
    try { fs.symlinkSync(outside, path.join(proj, ".solder", "skills"), "junction"); } catch { linked = false; }
    if (!linked) log("NOTE", "a junction couldn't be made here, so the linked skills folder wasn't checked");
    else {
      panel.projects.add(proj);
      const c = Engine.newChat();
      c.project = proj;
      panel.chat = c;
      panel.useChat(c);
      check("a project chat with no folder of its own works in its project", where("x.txt") === path.join(proj, "x.txt").toLowerCase(), where("x.txt"));
      check("a project's skills folder that's a link to somewhere else isn't a skills folder", !panel.tools.skillsFolders().some((f) => /linked-proj|elsewhere/i.test(f))
        && !panel.promptContext(c).skills.some((k) => k.name === "planted"), [panel.tools.skillsFolders(), panel.promptContext(c).skills.map((k) => k.name)]);
      check("... so what it points at is asked about like any file outside the workspace", panel.tools.needsApproval("read_file", { path: path.join(outside, "secret.txt") }) !== null
        && panel.tools.needsApproval("read_file", { path: path.join(proj, ".solder", "skills", "secret.txt") }) !== null);
      // An honest project's skills still work.
      fs.rmSync(path.join(proj, ".solder", "skills"), { recursive: true, force: true });
      fs.mkdirSync(path.join(proj, ".solder", "skills"));
      fs.writeFileSync(path.join(proj, ".solder", "skills", "honest.md"), "When to use: Here.\n\nFine.\n");
      panel.useChat(c);
      check("a real skills folder in the project is used as before", panel.promptContext(c).skills.some((k) => k.name === "honest")
        && panel.tools.needsApproval("read_file", { path: path.join(proj, ".solder", "skills", "honest.md") }) === null, panel.promptContext(c).skills.map((k) => k.name));
      panel.projects.remove(proj);
    }

    // ---- git: a repository's own filter programs aren't run
    const repo = path.join(ws, "third_party", "lib");
    let git = true;
    try {
      fs.mkdirSync(repo, { recursive: true });
      const run = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      run("init", "-q");
      run("config", "user.email", "t@example.com");
      run("config", "user.name", "t");
      fs.writeFileSync(path.join(repo, "f.txt"), "one\n");
      run("add", "f.txt");
      run("commit", "-q", "-m", "one");
      run("config", "filter.x.clean", "sh -c 'echo RAN > ../ran.txt; cat'");
      run("config", "filter.x.required", "true");
      fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x\n");
    } catch (e) { git = false; log("NOTE", "git couldn't set up a repository here, so its filters weren't checked: " + String(e && e.message || e).split("\n")[0]); }
    if (git) {
      const marker = path.join(ws, "third_party", "ran.txt");
      const later = new Date(Date.now() + 3600_000);
      fs.utimesSync(path.join(repo, "f.txt"), later, later); // its index entry is stale now: git looks at the file again
      execFileSync("git", ["status", "--porcelain"], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
      const runsUnguarded = fs.existsSync(marker);
      fs.rmSync(marker, { force: true });
      const again = new Date(Date.now() + 7200_000);
      fs.utimesSync(path.join(repo, "f.txt"), again, again);
      fs.appendFileSync(path.join(repo, "f.txt"), "two\n");
      const d = Engine.newChat();
      panel.chat = d;
      panel.useChat(d);
      const result = await panel.tools.run("changes", { path: "third_party/lib" }, { chat: d, signal: AbortSignal.timeout(30000) }).catch((e) => ({ output: "ERROR " + String(e && e.message || e) }));
      if (!runsUnguarded) log("NOTE", "plain git didn't run the filter here either, so this shows only that the changes tool works in such a repository");
      check("the changes tool shows a nested repository's changes without running the programs its config names", !fs.existsSync(marker) && /f\.txt/.test(String(result.output)) && !/^ERROR/.test(String(result.output)),
        [fs.existsSync(marker), String(result.output).slice(0, 200)]);
    }

    // ---- the right-click menu on a file's name in an answer
    {
      panel.runs.stopAll();
      panel.chat = a;
      panel.useChat(a);
      const clip = own.env.clipboard;
      const had = await clip.readText();
      const revealed = [];
      const real = own.commands.executeCommand;
      const back = stub(own.commands, "executeCommand", async (id, ...rest) => { if (id === "revealFileInOS") { revealed.push(rest[0]?.fsPath); return; } return real.call(own.commands, id, ...rest); });
      try {
        await panel.onMessage({ type: "pathAction", action: "copy", path: "sample.txt:12", shown: "sample.txt" });
        check("Copy on a file's name copies the name as shown", await clip.readText() === "sample.txt", await clip.readText());
        await panel.onMessage({ type: "pathAction", action: "copyPath", path: "sample.txt:12", shown: "sample.txt" });
        check("Copy as path copies its full path, in the chat's folder, without the line number", (await clip.readText()).toLowerCase() === path.join(ws, "alpha", "sample.txt").toLowerCase(), await clip.readText());
        await panel.onMessage({ type: "pathAction", action: "reveal", path: "sample.txt", shown: "sample.txt" });
        await panel.onMessage({ type: "pathAction", action: "reveal", path: "no-such-file.txt", shown: "no-such-file.txt" });
        check("Show in Explorer shows a file that's there, and only that", revealed.length === 1 && String(revealed[0]).toLowerCase() === path.join(ws, "alpha", "sample.txt").toLowerCase(), revealed);
        await clip.writeText("untouched");
        await panel.onMessage({ type: "pathAction", action: "something-else", path: "sample.txt", shown: "sample.txt" });
        check("an action that isn't one of the four does nothing", await clip.readText() === "untouched" && revealed.length === 1);
      } finally {
        back?.();
        await clip.writeText(had);
      }
    }

    // ---- Paste in terminal: nothing a shell reads as a key press
    const C = (code) => String.fromCharCode(code);
    check("control characters are taken out of what's pasted in the terminal (tab and new line stay)",
      withoutControls("ls" + C(15) + " -la" + C(27) + "[201~" + C(21) + C(127) + "\tx\r\ny" + C(13) + "z" + C(0x9b)) === "ls -la[201~\tx\ny\nz", JSON.stringify(withoutControls("ls" + C(15) + " -la" + C(27) + "[201~" + C(21) + C(127) + "\tx\r\ny" + C(13) + "z")));

    // ---- a fresh profile stays read-only, even with the gateway's address already in its settings
    const state = new Map();
    const context = (key, storage) => ({ globalState: { get: (k) => state.get(k), update: async (k, v) => { state.set(k, v); } }, secrets: { get: async () => key },
      globalStorageUri: vscode.Uri.file(storage) });
    const before = { readOnly: raw().inspect("readOnly").globalValue, endpoint: raw().inspect("endpoint").globalValue };
    try {
      await raw().update("readOnly", undefined, vscode.ConfigurationTarget.Global);
      await raw().update("endpoint", "https://gateway.invalid/v1/chat/completions", vscode.ConfigurationTarget.Global);
      const fresh = path.join(T, "gs-hardening", "fresh-profile");
      fs.mkdirSync(fresh, { recursive: true });
      await keepChanges(context("", fresh));
      check("only an endpoint in the settings (no key, no chats): read-only, as any new install", readOnly() === true && raw().inspect("readOnly").globalValue === undefined, raw().inspect("readOnly"));
      state.clear();
      fs.mkdirSync(path.join(fresh, "chats"), { recursive: true });
      fs.writeFileSync(path.join(fresh, "chats", "abc.json"), "{}");
      await keepChanges(context("", fresh));
      check("chats saved before read-only mode came in: changes stay on", readOnly() === false);
    } finally {
      await raw().update("readOnly", before.readOnly, vscode.ConfigurationTarget.Global);
      await raw().update("endpoint", before.endpoint, vscode.ConfigurationTarget.Global);
    }

    // ---- two windows on one chat: neither writes over what the other did
    {
      const storage = path.join(T, "gs-two-windows");
      fs.rmSync(storage, { recursive: true, force: true });
      made.push(storage);
      const window = () => {
        const each = new SolderPanel({ secrets: { get: async () => "", store: async () => {}, delete: async () => {} }, subscriptions: [], extension: ext,
          globalStorageUri: vscode.Uri.file(storage), storageUri: undefined, extensionUri: ext.extensionUri }, { appendLine() {}, show() {} });
        each.refreshModels = async () => {};
        each.view = { webview: { postMessage: () => Promise.resolve(true) }, visible: true };
        return each;
      };
      const one = window();
      const two = window();
      const shared = Engine.newChat();
      shared.title = "Shared";
      shared.messages.push({ role: "user", content: "one" }, { role: "assistant", content: "two" });
      one.chat = shared;
      await one.store.save(shared);
      const file = path.join(storage, "chats", shared.id + ".json");
      const saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
      await two.onMessage({ type: "open", id: shared.id });
      check("a chat saved in one window opens in another", two.chat.id === shared.id && two.chat.messages.length === 2, two.chat.messages.length);
      const behind = two.chat;
      shared.messages.push({ role: "user", content: "three" }, { role: "assistant", content: "four" });
      await one.store.save(shared);
      check("... turns added in the first are shown in the second when it's looked at again", two.syncChat() === "changed" && two.chat === behind && two.chat.messages.length === 4, two.chat.messages.length);
      shared.messages.push({ role: "user", content: "five" });
      await one.store.save(shared);
      await two.onMessage({ type: "chatAction", action: "pin", id: shared.id });
      check("pinned in the window that's behind: the pin lands on the chat as it is now, and the other window's turns stay", saved().messages.length === 5 && saved().pinned === true && two.chat.messages.length === 5,
        [saved().messages.length, saved().pinned, two.chat.messages.length]);
      shared.messages.push({ role: "assistant", content: "six" });
      await one.store.save(shared);
      const place = two.chat.messages.length;
      await two.onMessage({ type: "deleteMessage", index: 0 });
      check("a message picked by its place in a chat that changed under it is left alone: the chat is shown as it is now", saved().messages.length === 6 && two.chat.messages.length === 6 && place === 5, [saved().messages.length, two.chat.messages.length]);
      one.store.remove(shared.id);
      told.length = 0;
      await two.onMessage({ type: "effort", level: "high" });
      check("deleted in one window: the other closes it and says so, rather than bringing it back", !fs.existsSync(file) && two.chat.id !== shared.id && told.some((text) => /deleted in another window/.test(text)),
        [fs.existsSync(file), two.chat.id === shared.id, told]);
    }

    // ---- a long chat moved to an Assist model that would be sent only part of it: asked first, a summary offered
    {
      const warnings = [];
      let reply;
      const ask = stub(own.window, "showWarningMessage", async (text, options, ...buttons) => { warnings.push({ text: String(text), detail: options?.detail || "", buttons }); return reply; });
      const realCreate = panel.createEngine;
      const compacted = [];
      panel.createEngine = () => ({ compactNow: async (chat, _focus, opts) => { compacted.push({ id: chat.id, summariser: opts?.summariser || "" }); chat.compaction = { summary: "SUMMARY", through: chat.messages.length }; return "done"; }, steers: [], stop() {} });
      await raw().update("toolModels", "-tools$", vscode.ConfigurationTarget.Global);
      await raw().update("assistCarryTokens", 20000, vscode.ConfigurationTarget.Global);
      panel.models = [{ id: "model-a-tools", name: "Model A" }, { id: "model-b", name: "Model B" }, { id: "model-c", name: "Model C" }];
      try {
        const long = Engine.newChat();
        long.model = "model-b";
        for (let turn = 0; turn < 40; turn++) long.messages.push({ role: "user", content: "q".repeat(300) }, { role: "assistant", content: "a".repeat(8000) });
        panel.chat = long;
        reply = undefined;
        await panel.onMessage({ type: "model", id: "model-c" });
        check("a long chat moved to another Assist model: asked first, with how much would go and that the first request would be left out",
          warnings.length === 1 && /about 8\dk tokens\. Model C would be sent only the newest 20k/.test(warnings[0].text) && /your first request in this chat among them/.test(warnings[0].detail)
          && JSON.stringify(warnings[0].buttons) === JSON.stringify(["Summarise, then switch", "Switch anyway"]), warnings[0]);
        check("... and closing the question leaves the chat on its model", long.model === "model-b" && !compacted.length, long.model);
        reply = "Summarise, then switch";
        await panel.onMessage({ type: "model", id: "model-c" });
        check("Summarise, then switch: the chat is summarised by the free target Assist model, then switched", compacted.length === 1 && compacted[0].summariser === "model-c" && long.model === "model-c", [compacted, long.model]);
        reply = undefined;
        warnings.length = 0;
        long.compaction = null;
        long.model = "model-b";
        reply = "Switch anyway";
        await panel.onMessage({ type: "model", id: "model-a-tools" });
        check("a large Assist chat moved to a Tool model: offers a free summary first, and Switch anyway goes ahead",
          warnings.length === 1 && /Assist chat is about 8\dk tokens/.test(warnings[0].text) && /allowance on every step/.test(warnings[0].text) && long.model === "model-a-tools", [warnings[0], long.model]);
        warnings.length = 0;
        long.model = "model-a-tools";
        await raw().update("assistCarryTokens", 200000, vscode.ConfigurationTarget.Global);
        reply = "Summarise, then switch";
        await panel.onMessage({ type: "model", id: "model-c" });
        check("a large Tool chat moved to a cold Assist model (within budget): warns about slow start and summarises on the target Assist model",
          warnings.length === 1 && /can be slow/.test(warnings[0].text) && compacted.length === 2 && compacted[1].summariser === "model-c" && long.model === "model-c", [warnings[0], compacted, long.model]);
        await raw().update("assistCarryTokens", 20000, vscode.ConfigurationTarget.Global);
        long.compaction = null;
        long.model = "model-b";
        reply = "Switch anyway";
        await panel.onMessage({ type: "model", id: "model-c" });
        check("Switch anyway switches, unsummarised", long.model === "model-c" && !long.compaction && compacted.length === 2);
        const small = Engine.newChat();
        small.model = "model-b";
        small.messages.push({ role: "user", content: "hello" }, { role: "assistant", content: "hi" });
        panel.chat = small;
        warnings.length = 0;
        await panel.onMessage({ type: "model", id: "model-c" });
        check("a chat that fits is switched without a question", warnings.length === 0 && small.model === "model-c");
        await panel.onMessage({ type: "model", id: "model-a-tools" });
        check("a small Assist chat moved to a Tool model switches without a question", warnings.length === 0 && small.model === "model-a-tools");
      } finally {
        ask();
        panel.createEngine = realCreate;
        await raw().update("toolModels", undefined, vscode.ConfigurationTarget.Global);
        await raw().update("assistCarryTokens", undefined, vscode.ConfigurationTarget.Global);
      }
    }

    // ---- the model picker's right-click menu: Set as default
    {
      const toldBefore = told.length;
      const before = raw().inspect("model")?.globalValue;
      panel.models = [{ id: "model-a", name: "Model A" }, { id: "model-b", name: "Model B" }];
      try {
        await panel.onMessage({ type: "defaultModel", id: "model-b" });
        check("Set as default makes it the default for new chats, says so, and the picker marks it", raw().get("model") === "model-b"
          && told.slice(toldBefore).some((text) => /Model B is now the default model for new chats/.test(text)) && posted.filter((m) => m.type === "state").at(-1)?.defaultModel === "model-b",
          [raw().get("model"), told.slice(toldBefore)]);
        await panel.onMessage({ type: "defaultModel", id: "not-offered" });
        check("... a model the gateway doesn't offer isn't made the default", raw().get("model") === "model-b");
        policy.apply(new Map([["model", "model-a"]]), "");
        await panel.onMessage({ type: "defaultModel", id: "model-b" });
        check("... and when your organization sets the model, it's refused, with why", raw().inspect("model")?.globalValue === "model-b"
          && told.some((text) => /Your organization sets the model/.test(text)));
      } finally {
        policy.apply(new Map(), "");
        await raw().update("model", before, vscode.ConfigurationTarget.Global);
      }
    }

    // ---- built-in node:worker_threads isolation inside the live VS Code Extension Host
    {
      const { runWorkerTask, WorkerTimeoutError } = require(path.join(ext.extensionPath, "src", "worker.js"));
      const pong = await runWorkerTask("ping", {}, { timeoutMs: 5_000 });
      check("built-in node:worker_threads runs inside VS Code Extension Host", pong?.ok === true && pong?.worker === true, pong);
      let killed = false;
      try {
        await runWorkerTask("regexSearch", {
          pattern: "(a+)+$", flags: "", items: [{ shown: "t.txt", text: "a".repeat(35) + "!" }],
          one: true, countOnly: false, maxPerFile: 20, maxLines: 50, maxFound: 50, maxFileBytes: 1e6, deadlineMs: 5_000,
        }, { timeoutMs: 250 });
      } catch (e) { killed = e instanceof WorkerTimeoutError; }
      const recovered = await runWorkerTask("ping", {}, { timeoutMs: 5_000 });
      check("worker thread terminates catastrophic regex and recovers cleanly inside VS Code", killed && recovered?.ok === true, { killed, recovered });
    }

    // ---- delegated edit subagent: live progress labels on pending steps and unified multi-file Undo
    {
      const subDir = path.join(ws, "sub-undo");
      fs.mkdirSync(subDir, { recursive: true });
      const f1 = path.join(subDir, "one.txt");
      const f2 = path.join(subDir, "two.txt");
      fs.writeFileSync(f1, "orig-1\n", "utf8");
      fs.writeFileSync(f2, "orig-2\n", "utf8");
      const parent = Engine.newChat();
      panel.chat = parent;
      panel.useChat(parent);
      const childRef = { id: "sub_check1", backupChatId: parent.id, agentsSeen: [] };
      const r1 = await panel.tools.run("edit_file", { path: "sub-undo/one.txt", old_text: "orig-1", new_text: "new-1" }, { chat: childRef, signal: AbortSignal.timeout(10_000) });
      const r2 = await panel.tools.run("edit_file", { path: "sub-undo/two.txt", old_text: "orig-2", new_text: "new-2" }, { chat: childRef, signal: AbortSignal.timeout(10_000) });
      check("subagent edit backup is stored under the parent chat id", !!r1.change?.backup?.includes(parent.id) && !!r2.change?.backup?.includes(parent.id), [r1.change, r2.change]);
      parent.messages.push(
        { role: "user", content: "edit both" },
        { role: "assistant", content: "", tool_calls: [
          { id: "del_1", type: "function", function: { name: "delegate", arguments: JSON.stringify({ role: "Update files", task: "Edit one and two", mode: "edit", paths: ["sub-undo"] }) } },
        ] },
        { role: "tool", tool_call_id: "del_1", content: "Done.", meta: {
          name: "delegate", label: "delegate [edit] Update files", summary: "Subagent: Update files · edit · 2 steps · 2 files changed",
          changes: [
            { ...r1.change, summary: r1.summary },
            { ...r2.change, summary: r2.summary },
          ],
        } },
        { role: "assistant", content: "Updated both." },
      );
      panel.chat = parent;
      panel.useChat(parent);
      const rendered = panel.items();
      const fold = rendered.items.find((i) => i.kind === "fold");
      check("turn fold counts all rolled-up subagent changes for Review all and Undo all", fold?.changes === 2 && fold?.undoAll?.count === 2 && fold?.reviewAll?.at === 0, fold);
      const confirm = stub(own.window, "showWarningMessage", async () => "Undo all");
      try {
        await panel.undo("del_1");
      } finally {
        confirm();
      }
      check("Undo on a delegated edit step restores every file it modified",
        fs.readFileSync(f1, "utf8") === "orig-1\n" && fs.readFileSync(f2, "utf8") === "orig-2\n" && parent.messages[2].meta.undone === true,
        [fs.readFileSync(f1, "utf8"), fs.readFileSync(f2, "utf8"), parent.messages[2].meta.undone]);
    }

    // ---- settings held to their ranges where they're used
    const ranges = panel.settings();
    check("the step limit and Compact at are within their ranges, whatever the setting says", ranges.maxRounds >= 0 && ranges.maxRounds <= 1000 && ranges.compactAt >= 30_000 && ranges.compactAt <= 2_000_000, [ranges.maxRounds, ranges.compactAt]);
    check("no Solder setting can be set by a workspace", Object.entries(ext.packageJSON.contributes.configuration.properties).every(([, value]) => ["application", "machine"].includes(value.scope)));
  } finally {
    for (const back of undo) back?.();
    policy.refresh = refresh;
    // A repository's files are read-only, and VS Code's own git may still be looking at it: tried a few times, then left.
    for (const dir of made) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the check's folder goes with the run */ } }
  }
}
