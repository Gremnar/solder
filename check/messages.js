// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js messages` (see check/README.md).
// Runs inside a real VS Code extension host: Edit and Delete on your messages, with VS Code's own confirm dialog
// (answered here), the chat saved without them, and Edit's text sent back to the box.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
let REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "messages.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function () {
  fs.writeFileSync(LOG, `=== messages ${new Date().toISOString()}\n`);
  try { await Promise.race([main(), sleep(60000).then(() => log("!!! timed out: something is waiting for an answer"))]); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

function stub(owner, name, fn) {
  const old = owner[name];
  try { owner[name] = fn; } catch { return null; }
  if (owner[name] !== fn) return null;
  return () => { owner[name] = old; };
}

const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  await ext.activate();
  check("activates", ext.isActive);
  const loaded = Object.keys(require.cache).filter((key) => /[\\/]src[\\/]policy\.js$/i.test(key));
  if (loaded.length) REPO = path.dirname(path.dirname(loaded[0]));
  const { SolderPanel } = require(path.join(REPO, "src", "panel.js"));
  const own = require("node:module").createRequire(path.join(REPO, "src", "panel.js"))("vscode");
  const asked = [];
  let answer;
  const undo = [stub(own.window, "showWarningMessage", async (text, options, ...buttons) => { asked.push({ text: String(text), modal: !!options?.modal, buttons }); return answer; })];
  check("VS Code's prompts can be stood in for", undo.every(Boolean));
  try {
    const panel = new SolderPanel({ secrets: { get: async () => "", store: async () => {}, delete: async () => {} }, subscriptions: [], extension: ext,
      globalStorageUri: vscode.Uri.file(path.join(T, "gs-messages")), storageUri: undefined, extensionUri: ext.extensionUri }, { appendLine() {}, show() {} });
    panel.refreshModels = async () => {};
    const posted = [];
    panel.view = { webview: { postMessage: (m) => { posted.push(m); return Promise.resolve(true); } }, visible: true };
    const fill = () => {
      panel.chat.messages = [
        { role: "user", content: "(t)\n\nfirst", meta: { typed: "first" } },
        { role: "assistant", content: "One." },
        { role: "user", content: "(t)\n\nthe wrong paste", meta: { typed: "the wrong paste" } },
        { role: "assistant", content: "", tool_calls: [call("a", "read_file", { path: "a.js" })] },
        { role: "tool", tool_call_id: "a", content: "A", meta: {} },
        { role: "assistant", content: "Two." },
        { role: "user", content: "(t)\n\nthird", meta: { typed: "third" } },
        { role: "assistant", content: "Three." },
      ];
    };
    fill();
    await panel.store.save(panel.chat);
    const saved = () => panel.store.load(panel.chat.id)?.messages.map((m) => m.meta?.typed ?? m.content) ?? [];

    // ---- Delete: asks, and the answer decides
    answer = undefined;
    await panel.onMessage({ type: "deleteMessage", index: 2 });
    check("Delete asks first (a modal), and Cancel changes nothing", asked.length === 1 && asked[0].modal && /Delete this message and its reply/.test(asked[0].text) && panel.chat.messages.length === 8, asked);
    answer = "Delete";
    await panel.onMessage({ type: "deleteMessage", index: 2 });
    check("Delete takes out the message and its turn, and the chat is saved that way", JSON.stringify(saved()) === JSON.stringify(["first", "One.", "third", "Three."]), saved());

    // ---- Edit: the last message goes without asking; an earlier one asks, naming what goes with it
    asked.length = 0;
    posted.length = 0;
    await panel.onMessage({ type: "editMessage", index: 2 });
    check("Edit on the last message doesn't ask, takes it and its reply, and puts it back in the box", asked.length === 0 && JSON.stringify(saved()) === JSON.stringify(["first", "One."])
      && posted.some((m) => m.type === "editText" && m.text === "third"), [asked, saved(), posted.filter((m) => m.type === "editText")]);
    fill();
    await panel.store.save(panel.chat);
    answer = "Edit";
    await panel.onMessage({ type: "editMessage", index: 0 });
    check("Edit on an earlier message says how many go with it, then takes them all", /The 2 messages after it, and their replies/.test(asked.at(-1)?.text || "") && saved().length === 0, [asked.at(-1), saved()]);

    // ---- Paste in terminal: into a terminal, never run (no Enter), the clipboard put back
    const typed = [];
    // A terminal VS Code says is cmd: PowerShell's own way is below.
    const fakeTerminal = { name: "Solder", state: { shell: "cmd" }, show() {}, sendText(text, run) { typed.push([text, run]); }, dispose() {} };
    const pastes = [];
    const restore = [
      stub(own.window, "createTerminal", () => fakeTerminal),
      stub(own.commands, "executeCommand", async (id, ...rest) => { if (id === "workbench.action.terminal.paste") { pastes.push(await own.env.clipboard.readText()); return; } return vscode.commands.executeCommand(id, ...rest); }),
    ];
    try {
      if (!own.window.activeTerminal && !own.window.terminals.length) {
        await panel.onMessage({ type: "pasteInTerminal", text: "Get-ChildItem -Recurse\n\n" });
        check("one line is typed into the terminal without Enter, trailing newlines left off", JSON.stringify(typed) === JSON.stringify([["Get-ChildItem -Recurse", false]]), typed);
        await own.env.clipboard.writeText("what you had copied");
        // Several lines are asked about once, first: some shells run each pasted line without waiting for Enter.
        const warned = [];
        let reply;
        const ask = stub(own.window, "showWarningMessage", async (text, options, ...buttons) => { warned.push({ text: String(text), detail: options?.detail || "", buttons }); return reply; });
        restore.push(ask);
        await panel.onMessage({ type: "pasteInTerminal", text: "$a = 1\n\nWrite-Output $a\n" });
        check("several lines: asked once before anything is pasted, saying how many and why; no means nothing is pasted",
          warned.length === 1 && /Paste 2 lines into the terminal/.test(warned[0].text) && /without waiting for Enter/.test(warned[0].detail) && pastes.length === 0
          && await own.env.clipboard.readText() === "what you had copied", [warned, pastes]);
        reply = "Paste";
        await panel.onMessage({ type: "pasteInTerminal", text: "$a = 1\nWrite-Output $a\n" });
        check("... yes pastes them through VS Code's own terminal paste, still without Enter", warned.length === 2 && JSON.stringify(pastes) === JSON.stringify(["$a = 1\nWrite-Output $a"]), pastes);
        typed.length = 0;
        await panel.onMessage({ type: "pasteInTerminal", text: "Get-Date" });
        check("... and one line is never asked about", warned.length === 2 && typed.length === 1, [warned.length, typed]);
        // "Don't ask again" is the chat's own: that chat stops asking, another still does.
        const asking = panel.chat;
        const second = warned[1].buttons[1];
        reply = second;
        await panel.onMessage({ type: "pasteInTerminal", text: "$b = 2\nWrite-Output $b\n" });
        check("the warning offers to stop asking in this chat, and pastes when that's picked", /don't ask again in this chat/.test(String(second)) && warned.length === 3
          && pastes.length === 2 && asking.pasteUnasked === true, [warned.at(-1)?.buttons, pastes.length]);
        reply = undefined;
        await panel.onMessage({ type: "pasteInTerminal", text: "$c = 3\nWrite-Output $c\n" });
        check("... from then on, several lines are pasted in that chat without asking", warned.length === 3 && pastes.length === 3 && pastes.at(-1) === "$c = 3\nWrite-Output $c", [warned.length, pastes]);
        await panel.onMessage({ type: "new" });
        await panel.onMessage({ type: "pasteInTerminal", text: "$d = 4\nWrite-Output $d\n" });
        check("... and another chat still asks (no answer: nothing pasted)", panel.chat !== asking && warned.length === 4 && pastes.length === 3, [warned.length, pastes.length]);
        asking.pasteUnasked = false;
        panel.chat = asking;
        // PowerShell: several lines go in as one command, `Invoke-Expression @'…'@`, typed without Enter and not asked about.
        fakeTerminal.state.shell = "pwsh";
        typed.length = 0;
        const ifElse = "if ($e) {\n  'yes'\n}\nelse {\n  'no'\n}";
        await panel.onMessage({ type: "pasteInTerminal", text: ifElse + "\n" });
        check("PowerShell: several lines are typed in as one command, inside Invoke-Expression @'…'@, without Enter, and not asked about",
          JSON.stringify(typed) === JSON.stringify([["Invoke-Expression @'\n" + ifElse + "\n'@", false]]) && warned.length === 4 && pastes.length === 3, [typed, warned.length]);
        typed.length = 0;
        await panel.onMessage({ type: "pasteInTerminal", text: "Get-Date" });
        check("... one line is typed as it is", JSON.stringify(typed) === JSON.stringify([["Get-Date", false]]), typed);
        typed.length = 0;
        await panel.onMessage({ type: "pasteInTerminal", text: "using namespace System.IO\n[Path]::GetTempPath()" });
        check("... code with using (which must start a script) goes in as before: asked about, not wrapped", typed.length === 0 && warned.length === 5, [typed, warned.length]);
        fakeTerminal.state.shell = "cmd";
        await sleep(1200);
        check("... and your clipboard is put back", await own.env.clipboard.readText() === "what you had copied");
      } else log("SKIP Paste in terminal: this window already has a terminal");
    } finally {
      for (const back of restore) back?.();
    }

    // ---- attachments: a long paste and text files go above the box as chips, then with the message
    {
      const told = [];
      const quiet = stub(own.window, "showInformationMessage", async (text) => { told.push(String(text)); return undefined; });
      const asked2 = [];
      const realCreate = panel.createEngine;
      panel.createEngine = () => ({ ask: async (chat, text, extra) => { asked2.push({ text, extra }); }, steers: [], stop() {} });
      try {
        const dir = path.join(T, "attach");
        fs.mkdirSync(dir, { recursive: true });
        const small = path.join(dir, "app.log");
        const big = path.join(dir, "big.log");
        const binary = path.join(dir, "data.bin");
        fs.writeFileSync(small, Array.from({ length: 50 }, (_, i) => `line ${i + 1}: ok`).join("\r\n") + "\r\n");
        fs.writeFileSync(big, Array.from({ length: 4000 }, (_, i) => `entry ${i + 1}: something happened here`).join("\n"));
        fs.writeFileSync(binary, Buffer.from([1, 2, 0, 3, 0, 0, 4]));
        const log = Array.from({ length: 120 }, (_, i) => `ERR ${i}`).join("\n");
        panel.chat.messages = [];
        panel.chat.compaction = null;

        panel.attachPaste(log + "\n\n");
        check("a long paste becomes an attachment, with how long it is", panel.attachments.length === 1 && panel.attachments[0].lines === 120 && panel.attachments[0].kind === "paste", panel.attachments.map((a) => [a.kind, a.lines]));
        await panel.attachFiles([vscode.Uri.file(small), vscode.Uri.file(big), vscode.Uri.file(binary), vscode.Uri.file(small)]);
        check("text files attach: a short one whole, a long one by its path; a binary one is refused, and none twice",
          JSON.stringify(panel.attachments.map((a) => [a.kind, a.name, a.lines])) === JSON.stringify([["paste", "Pasted", 120], ["file", "app.log", 50], ["path", "big.log", 4000]])
          && /data\.bin isn't a text file/.test(told.join(" ")), [panel.attachments.map((a) => [a.kind, a.name, a.lines]), told]);
        check("... picked but not sent, the long one is still asked about like any file outside the workspace", panel.tools.needsApproval("read_file", { path: big }) !== null
          && panel.tools.needsApproval("read_file", { path: binary }) !== null);
        await panel.onMessage({ type: "removeAttachment", id: panel.attachments[1].id });
        check("an attachment can be taken off again", panel.attachments.length === 2 && panel.attachments.every((a) => a.name !== "app.log"));
        await panel.attachFiles([vscode.Uri.file(small)]);

        await panel.send({ text: "What went wrong?" });
        const sent = asked2[0];
        check("they go with the message: whole text in fences after it, the long file by path", !!sent && sent.text === "What went wrong?"
          && sent.extra.context.includes("(Pasted text, 120 lines:)\n```\nERR 0\n") && sent.extra.context.includes("(Attached file app.log, 50 lines:)\n```\nline 1: ok\nline 2: ok")
          && /\(Attached file .*big\.log, 4,000 lines: too long to send whole\./.test(sent.extra.context) && !sent.extra.context.includes("entry 2000"), sent && sent.extra.context.slice(0, 300));
        check("... as chips on the message, kept with it, and cleared from the box", JSON.stringify(sent.extra.chips.slice(-3)) === JSON.stringify(["Pasted · 120 lines", "big.log · 4,000 lines", "app.log · 50 lines"])
          && sent.extra.attachments.length === 3 && panel.attachments.length === 0, [sent.extra.chips, panel.attachments.length]);
        check("... and once sent, the long one can be read without asking", panel.tools.needsApproval("read_file", { path: big }) === null);

        panel.attachPaste(log);
        await panel.send({ text: "" });
        check("something attached and nothing typed still goes, with a line saying so", asked2.length === 2 && asked2[1].text === "(See what I've attached.)", asked2[1]?.text);
        await panel.send({ text: "" });
        check("nothing attached and nothing typed doesn't", asked2.length === 2);

        // Edit puts a message's attachments back above the box with its words.
        panel.chat.messages = [{ role: "user", content: "(t)\n\nWhat went wrong?\n\n(Pasted text…)", meta: { typed: "What went wrong?", chips: ["Pasted · 120 lines"], attachments: sent.extra.attachments } },
          { role: "assistant", content: "It broke." }];
        posted.length = 0;
        await panel.onMessage({ type: "editMessage", index: 0 });
        check("Edit brings a message's attachments back with its words", panel.attachments.length === 3 && panel.attachments[0].text.startsWith("ERR 0")
          && posted.some((m) => m.type === "editText" && m.text === "What went wrong?"), [panel.attachments.length, posted.filter((m) => m.type === "editText")]);
        panel.attachments = [];
      } finally {
        panel.createEngine = realCreate;
        quiet?.();
      }
    }

    // ---- what can't be changed
    fill();
    panel.chat.compaction = { through: 2, summary: "S" };
    asked.length = 0;
    await panel.onMessage({ type: "deleteMessage", index: 0 });
    check("a summarised message can't be changed", panel.chat.messages.length === 8 && asked.length === 0);
    await panel.onMessage({ type: "deleteMessage", index: 1 });
    check("... nor a reply (only your messages)", panel.chat.messages.length === 8);

    // ---- a message put back in the box that the page never acknowledges: Send waits and says why; on the second try
    // Reload panel is offered, and loading the page again brings the message in and lets Send through. The panel's
    // real page, in a tab of its own; its acknowledgements are dropped until the page has loaded a second time.
    const told = [], warned = [];
    const quiet = stub(own.window, "showInformationMessage", async (text) => { told.push(String(text)); return undefined; });
    const offer = stub(own.window, "showWarningMessage", async (text, ...buttons) => { warned.push({ text: String(text), buttons }); return "Reload panel"; });
    const tab = vscode.window.createWebviewPanel("solder.check", "Solder check", vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
    const receive = panel.receiveMessage;
    try {
      const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await sleep(100); return fn(); };
      let readies = 0, dropped = 0;
      panel.receiveMessage = async (view, m) => {
        if (m?.type === "ready") readies++;
        if (m?.type === "draftReceived" && readies < 2) { dropped++; return; }
        return receive.call(panel, view, m);
      };
      panel.chat.compaction = null;
      panel.draftReplies.clear(); // the stand-in view above acknowledged nothing
      panel.resolveWebviewView({ webview: tab.webview, get visible() { return tab.visible; }, onDidChangeVisibility: () => ({ dispose() {} }) });
      await until(() => readies === 1);
      panel.deliverDraftReply({ type: "editText", chatId: panel.chat.id, text: "returned words" });
      await until(() => dropped > 0);
      const held = () => panel.checkComposer({ type: "send", chatId: panel.chat.id, composer: panel.composerVersion(panel.settings()) });
      let seen = dropped;
      const first = held();
      check("Send waits for a message put back in the box, and says so", readies === 1 && first === false && panel.draftReplies.size === 1
        && told.at(-1) === "Solder is putting a message back in this chat's box. Check the box, then send again." && !warned.length, { readies, dropped, first, told, replies: panel.draftReplies.size, warned });
      await until(() => dropped > seen);
      seen = dropped;
      const second = held();
      await until(() => readies === 2);
      await until(() => panel.draftReplies.size === 0);
      check("... the replay went unanswered too: Reload panel is offered, and the page loads again and takes the message",
        second === false && warned.length === 1 && warned[0].buttons.join() === "Reload panel" && /hasn't arrived/.test(warned[0].text) && readies === 2
          && panel.draftReplies.size === 0, { second, warned, readies, dropped, replies: panel.draftReplies.size });
      await until(() => panel.composerDrafts?.has(panel.chat.id));
      const after = held();
      check("... with the message in the box, and Send no longer waits", panel.composerDrafts?.has(panel.chat.id) && after === true,
        { drafts: [...(panel.composerDrafts || [])], after, told: told.slice(-2) });
    } finally {
      panel.receiveMessage = receive;
      offer?.();
      quiet?.();
      tab.dispose();
    }
  } finally {
    for (const back of undo) back?.();
  }
}
