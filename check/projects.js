// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js projects` (see check/README.md).
// Runs inside a real VS Code extension host: a project is a folder with a .solder folder; its chats work in it and get
// its rules and skills (other chats don't); a project someone else set up is asked about first; the title's dropdown
// and the Projects screen show the right chats; renaming and removing; an organization that sets the skills.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
let REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "projects.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function () {
  fs.writeFileSync(LOG, `=== projects ${new Date().toISOString()}\n`);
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
  const { SolderPanel } = require(path.join(REPO, "src", "panel.js"));
  const { Engine } = require(path.join(REPO, "src", "engine.js"));
  const { projectKey } = require(path.join(REPO, "src", "projects.js"));
  const own = require("node:module").createRequire(path.join(REPO, "src", "panel.js"))("vscode");
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const mine = path.join(ws, "decloning");
  const theirs = path.join(ws, "shared-proj");
  for (const dir of [mine, theirs, path.join(T, "gs-projects")]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(mine, { recursive: true });
  fs.mkdirSync(path.join(theirs, ".solder", "skills"), { recursive: true });
  fs.writeFileSync(path.join(theirs, ".solder", "project.json"), JSON.stringify({ name: "Shared tooling" }));
  fs.writeFileSync(path.join(theirs, ".solder", "skills", "their_way.md"), "When to use: Anything in this project.\n\nDo it their way.\n");
  fs.writeFileSync(path.join(theirs, "AGENTS.md"), "Their rules.\n");

  const asked = [];
  const infoAsked = [];
  const openedFolders = [];
  let answer;
  let infoAnswer;
  const origExec = own.commands.executeCommand;
  const undo = [
    stub(own.window, "showWarningMessage", async (text, options, ...buttons) => { asked.push({ text: String(text), detail: options?.detail || "", buttons }); return answer; }),
    stub(own.window, "showInformationMessage", async (text, options, ...buttons) => { infoAsked.push({ text: String(text), detail: options?.detail || "", buttons }); return infoAnswer; }),
    stub(own.commands, "executeCommand", async (cmd, ...args) => {
      if (cmd === "vscode.openFolder") { openedFolders.push(args); return undefined; }
      return origExec.call(own.commands, cmd, ...args);
    }),
  ];
  check("VS Code's prompts can be stood in for", undo.every(Boolean));
  const refresh = policy.refresh;
  policy.refresh = async () => false;
  const gstore = new Map();
  const makeContext = () => ({
    secrets: { get: async () => "", store: async () => {}, delete: async () => {} },
    globalState: { get: (k) => gstore.get(k), update: async (k, v) => { if (v === undefined) gstore.delete(k); else gstore.set(k, v); } },
    subscriptions: [], extension: ext,
    globalStorageUri: vscode.Uri.file(path.join(T, "gs-projects")), storageUri: undefined, extensionUri: ext.extensionUri,
  });
  const outside = path.join(T, "outside-proj-" + Date.now());
  try {
    const panel = new SolderPanel(makeContext(), { appendLine() {}, show() {} });
    panel.refreshModels = async () => {};
    const posted = [];
    panel.view = { webview: { postMessage: (m) => { posted.push(m); return Promise.resolve(true); } }, visible: true };
    const state = async () => {
      await panel._projectPageCache?.pending;
      posted.length = 0;
      panel.post();
      await Promise.all([...panel.projectNames.values()].map(item => item.pending));
      await panel._projectPageCache?.pending;
      return posted.filter((m) => m.type === "state").at(-1);
    };

    // ---- a new project: the folder gets a .solder folder, and it's on your list
    await panel.addProject(mine);
    check("New project makes the folder a project (.solder, a place for skills), named after it, and opens its page",
      fs.existsSync(path.join(mine, ".solder", "project.json")) && fs.statSync(path.join(mine, ".solder", "skills")).isDirectory()
      && panel.projects.has(mine) && panel.projectsView?.page.toLowerCase() === mine.toLowerCase() && asked.length === 0, [panel.projects.paths(), panel.projectsView]);
    let s = await state();
    check("... the Projects screen lists it, with its page", s.projects.projects.length === 1 && s.projects.projects[0].name === "decloning" && s.projects.page?.name === "decloning"
      && s.projects.page.rules.length === 0 && s.projects.page.skills.length === 0, s.projects);
    check("... and a project found in this window that isn't yours yet is offered, not used", s.projects.found.length === 0 || s.projects.found.every((f) => f.name !== "decloning"), s.projects.found);

    // ---- its rules and a skill, made from its page
    await panel.onMessage({ type: "projectRules", path: mine });
    const rules = path.join(mine, "AGENTS.md");
    check("Rules: the project's AGENTS.md is made (in the project's folder) and opened", fs.existsSync(rules) && (vscode.window.activeTextEditor?.document.uri.fsPath || "").toLowerCase() === rules.toLowerCase());
    fs.writeFileSync(rules, "Target SQL Server 2019. Never drop a database.\n");
    await panel.onMessage({ type: "projectSkillNew", path: mine, name: "restore steps", when: "Restoring a database copy." });
    const skillFile = path.join(mine, ".solder", "skills", "restore_steps.md");
    check("New skill on the page goes in the project's own skills folder, not yours", fs.existsSync(skillFile)
      && JSON.stringify(vscode.workspace.getConfiguration("solder").get("skillsFolders") || []).toLowerCase().indexOf("decloning") < 0, vscode.workspace.getConfiguration("solder").get("skillsFolders"));
    fs.writeFileSync(skillFile, "When to use: Restoring a database copy.\n\nTake the tail-log backup first.\n");
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    s = await state();
    check("... and the page shows the rules and the skill in full, to read", s.projects.page.rules[0]?.text.includes("Never drop a database") && s.projects.page.skills[0]?.name === "restore_steps"
      && s.projects.page.skills[0].text.includes("tail-log backup"), s.projects.page);

    // ---- a chat in the project: its folder, its rules, its skills
    await panel.newProjectChat(mine);
    const chat = panel.chat;
    check("New chat in the project works in its folder, and the screen closes", chat.project?.toLowerCase() === mine.toLowerCase() && chat.folder === "decloning" && panel.projectsView === null, [chat.project, chat.folder]);
    let context = panel.promptContext(chat);
    check("the model gets the project's rules, named by where they are", context.instructions.some((i) => i.path === "decloning/AGENTS.md" && i.text.includes("Never drop a database")), context.instructions.map((i) => i.path));
    check("... and its skill, with yours", context.skills.some((k) => k.name === "restore_steps" && k.path.toLowerCase() === skillFile.toLowerCase()), context.skills.map((k) => k.name));
    check("... the rules file isn't brought along again by the first read in that folder", (chat.agentsSeen || []).includes(rules.toLowerCase()));
    check("... reading the project's skill needs no approval, and comes back as a skill", panel.tools.needsApproval("read_file", { path: skillFile }) === null);
    const changeAsks = [["edit_file", skillFile], ["write_file", path.join(mine, ".solder", "skills", "another.md")], ["write_file", path.join(mine, ".solder", "project.json")], ["edit_file", rules]]
      .map(([name, file]) => String(panel.tools.needsApproval(name, { path: file })));
    check("... changing its skills, its project.json or its rules is asked about first: later chats follow them", changeAsks.slice(0, 3).every((reason) => /\.solder, a project's own folder/.test(reason))
      && /AGENTS\.md, rules the model follows in later chats/.test(changeAsks[3]) && panel.tools.needsApproval("read_file", { path: rules }) === null, changeAsks);
    const plain = Engine.newChat();
    panel.useChat(plain);
    context = panel.promptContext(plain);
    check("a chat that isn't in the project gets neither", !context.instructions.some((i) => i.path.startsWith("decloning/")) && !context.skills.some((k) => k.name === "restore_steps"),
      [context.instructions.map((i) => i.path), context.skills.map((k) => k.name)]);
    panel.useChat(chat);
    await panel.onMessage({ type: "settings" });
    check("Settings → Skills lists your own skills, not the open chat's project's", !panel.settingsScreen.view.skills.some((k) => k.name === "restore_steps"), panel.settingsScreen.view.skills.map((k) => k.name));
    await panel.onMessage({ type: "settingsScreen", action: "close" });

    // ---- the lists: the title's dropdown is the project's chats; the screen groups them
    chat.messages.push({ role: "user", content: "restore it", meta: { typed: "restore it" } }, { role: "assistant", content: "Done." });
    chat.title = "Restore the copy";
    await panel.store.save(chat);
    plain.messages.push({ role: "user", content: "hello", meta: { typed: "hello" } }, { role: "assistant", content: "Hi." });
    plain.title = "Just a question";
    await panel.store.save(plain);
    s = await state();
    const grouped = (/** @type {any} */ st) => st.chats.map((/** @type {any} */ c) => c.title + (c.project ? " @" + (st.projectList.find((/** @type {any} */ p) => p.key === c.project)?.name ?? "?") : "")).sort().join();
    check("the dropdown gets every chat marked with its project, the projects to group them by, and the chip names this chat's", grouped(s) === "Just a question,Restore the copy @decloning" && s.project?.name === "decloning" && s.project.key === s.projectList[0]?.key && s.projectList[0].missing === false, [grouped(s), s.project, s.projectList]);
    await panel.onMessage({ type: "new" });
    check("New chat (the + button) is in no project, and not in the project's folder", !panel.chat.project && !panel.chat.folder && panel.chat.id !== chat.id && (await state()).project === null && panel.tools.projectSkills === "", [panel.chat.project, panel.chat.folder, panel.tools.projectSkills]);
    await panel.onMessage({ type: "open", id: plain.id });
    s = await state();
    check("in a chat with no project, the dropdown has the same chats and no project chip", grouped(s) === "Just a question,Restore the copy @decloning" && s.project === null, grouped(s));
    await panel.onMessage({ type: "projects" });
    s = await state();
    check("the Projects screen groups them: the project with its chat, the rest under other chats", s.projects.projects[0].chats.map((c) => c.title).join() === "Restore the copy"
      && s.projects.other.map((c) => c.title).join() === "Just a question" && s.projects.page === null, s.projects);
    await panel.onMessage({ type: "open", id: chat.id });
    check("opening a chat from the screen closes it", panel.projectsView === null && panel.chat.id === chat.id);

    // ---- moving existing chats into and out of a project (drag-and-drop & right-click)
    await panel.onMessage({ type: "open", id: plain.id });
    await panel.onMessage({ type: "moveChatProject", id: plain.id, project: mine });
    s = await state();
    check("dragging a chat into a project updates its project, working folder, skills, and saved file",
      panel.chat.project && projectKey(panel.chat.project) === projectKey(mine)
      && s.project?.name === "decloning" && panel.tools.projectSkills !== ""
      && panel.store.load(plain.id)?.project && projectKey(panel.store.load(plain.id).project) === projectKey(mine),
      [panel.chat.project, panel.chat.folder, s.project]);
    await panel.onMessage({ type: "chatAction", action: "removeFromProject", id: plain.id });
    s = await state();
    check("Remove from project moves the chat back to Other chats and clears its project skills",
      !panel.chat.project && !panel.chat.folder && s.project === null && panel.tools.projectSkills === ""
      && !panel.store.load(plain.id)?.project, [panel.chat.project, panel.chat.folder, s.project]);
    await panel.onMessage({ type: "moveChatProject", id: plain.id, project: theirs });
    check("moving a chat into an untrusted project (not on your list) is refused",
      !panel.chat.project && !panel.store.load(plain.id)?.project, panel.chat.project);
    await panel.onMessage({ type: "open", id: chat.id });

    // ---- launching a new chat in a project outside this workspace or in an empty window + reload handoff
    fs.mkdirSync(outside, { recursive: true });
    await panel.addProject(outside);
    check("a project outside the workspace can be created and added", panel.projects.has(outside));
    infoAsked.length = 0;
    openedFolders.length = 0;
    infoAnswer = "Open in new window";
    await panel.newProjectChat(outside);
    const pendingList = () => {
      const v = gstore.get("solder.pendingChat");
      return Array.isArray(v) ? v : (v ? [v] : []);
    };
    const pendingOutside = pendingList().find((e) => projectKey(e.folder) === projectKey(outside));
    check("newProjectChat outside workspace offers Open in new window, records pending handoff, and invokes vscode.openFolder",
      infoAsked.length === 1 && /Add to workspace/.test(infoAsked[0].buttons.join(",")) && /Open in new window/.test(infoAsked[0].buttons.join(","))
      && pendingOutside?.kind === "newProject" && !!pendingOutside.reqId
      && openedFolders.length === 1 && openedFolders[0][1]?.forceNewWindow === true, [infoAsked, gstore.get("solder.pendingChat"), openedFolders]);
    // A window that does NOT contain `outside` must leave the pending handoff untouched for the new window.
    const untouched = new SolderPanel(makeContext(), { appendLine() {}, show() {} });
    check("a window without the project folder leaves pendingChat for the target window",
      pendingList().some((e) => e.kind === "newProject" && projectKey(e.folder) === projectKey(outside)) && projectKey(untouched.chat.project || "") !== projectKey(outside), [gstore.get("solder.pendingChat"), untouched.chat.project]);
    // Simultaneous pending handoffs for two folders coexist, and consuming one leaves the other intact.
    await panel.savePendingChat({ kind: "newProject", folder: path.resolve(mine) });
    check("concurrent pending launches for different folders coexist in pendingChat",
      pendingList().length === 2
      && pendingList().some((e) => projectKey(e.folder) === projectKey(outside))
      && pendingList().some((e) => projectKey(e.folder) === projectKey(mine)), gstore.get("solder.pendingChat"));
    const afterConcurrent = new SolderPanel(makeContext(), { appendLine() {}, show() {} });
    check("consuming one concurrent handoff lands in that project and keeps the other folder's handoff",
      afterConcurrent.chat.messages.length === 0 && projectKey(afterConcurrent.chat.project || "") === projectKey(mine)
      && pendingList().length === 1 && projectKey(pendingList()[0].folder) === projectKey(outside),
      [afterConcurrent.chat.project, gstore.get("solder.pendingChat")]);
    gstore.delete("solder.pendingChat");
    // A restarted window that DOES contain the project folder consumes legacy single-object pendingChat and lands straight in a new project chat.
    gstore.set("solder.pendingChat", { kind: "newProject", folder: path.resolve(mine), at: Date.now() });
    const afterRestart = new SolderPanel(makeContext(), { appendLine() {}, show() {} });
    check("restarting with pending newProject chat lands directly in a fresh chat in that project and clears handoff",
      afterRestart.chat.messages.length === 0 && projectKey(afterRestart.chat.project || "") === projectKey(mine)
      && afterRestart.chat.folder === "decloning" && afterRestart.tools.projectSkills !== "" && !gstore.has("solder.pendingChat"),
      [afterRestart.chat.project, afterRestart.chat.folder, afterRestart.tools.projectSkills, gstore.get("solder.pendingChat")]);
    // Pending "open" handoff reopens the exact chat across a single→multi-root restart.
    gstore.set("solder.pendingChat", { kind: "open", id: chat.id, folder: path.resolve(mine), at: Date.now() });
    const afterOpenRestart = new SolderPanel(makeContext(), { appendLine() {}, show() {} });
    check("restarting with pending open chat reopens that exact chat and clears handoff",
      afterOpenRestart.chat.id === chat.id && !gstore.has("solder.pendingChat"), [afterOpenRestart.chat.id, gstore.get("solder.pendingChat")]);
    // Stale pending handoff is ignored and cleared.
    gstore.set("solder.pendingChat", { kind: "newProject", folder: path.resolve(mine), at: Date.now() - 300_000 });
    const afterStale = new SolderPanel(makeContext(), { appendLine() {}, show() {} });
    check("stale pendingChat (>2 min) is ignored and cleared",
      afterStale.chat.messages.length > 0 && !gstore.has("solder.pendingChat"), [afterStale.chat.id, gstore.get("solder.pendingChat")]);
    // Empty window (no workspace folder open): offers Open folder, records handoff, and opens folder in current window.
    const origRoots = panel.tools.roots.bind(panel.tools);
    panel.tools.roots = () => [];
    infoAsked.length = 0;
    openedFolders.length = 0;
    infoAnswer = "Open folder";
    await panel.newProjectChat(mine);
    panel.tools.roots = origRoots;
    const pendingMine = pendingList().find((e) => projectKey(e.folder) === projectKey(mine));
    check("newProjectChat with no folder open offers Open folder, records pending handoff, and calls vscode.openFolder",
      infoAsked.length === 1 && infoAsked[0].buttons.includes("Open folder")
      && pendingMine?.kind === "newProject" && !!pendingMine.reqId
      && openedFolders.length === 1 && openedFolders[0][1]?.forceNewWindow === false, [infoAsked, gstore.get("solder.pendingChat"), openedFolders]);
    gstore.delete("solder.pendingChat");
    panel.projects.remove(outside);
    infoAnswer = undefined;
    await panel.onMessage({ type: "open", id: chat.id });

    // ---- a project someone else set up: asked about first
    const opened = Date.now();
    await panel.onMessage({ type: "projects" });
    s = await state();
    check("the Projects screen opens at once: the look for projects in this window goes on behind it", Date.now() - opened < 1000 && !!panel.foundScan, [Date.now() - opened, !!panel.foundScan]);
    await panel.foundScan;
    s = await state();
    check("a project in this window that isn't yours yet is listed as found", s.projects.found.some((f) => f.name === "Shared tooling"), s.projects.found);
    asked.length = 0;
    answer = undefined;
    await panel.addProject(theirs);
    check("taking it on asks first, saying what it brings; no means it isn't used", asked.length === 1 && /Use the project "Shared tooling"\?/.test(asked[0].text) && /rules and 1 skill/.test(asked[0].detail)
      && !panel.projects.has(theirs), asked);
    const outsider = Engine.newChat();
    outsider.project = theirs;
    check("... a chat naming a project that isn't on your list gets nothing from it", !panel.promptContext(outsider).skills.some((k) => k.name === "their_way") && panel.projectOf(outsider) === null);
    // Read it first: its page, read-only, before you decide.
    answer = "Read it first";
    await panel.addProject(theirs);
    s = await state();
    check("Read it first (in the question) opens its page read-only: its rules and its skill, and it's still not yours", s.projects.page?.preview === true && s.projects.page.name === "Shared tooling"
      && s.projects.page.rules.some((r) => r.text.includes("Their rules")) && s.projects.page.skills.some((k) => k.name === "their_way") && !panel.projects.has(theirs), s.projects.page);
    await panel.onMessage({ type: "projectSkillNew", path: theirs, name: "sneaky", when: "Always." });
    await panel.onMessage({ type: "projectRename", path: theirs, name: "Mine now" });
    await panel.onMessage({ type: "projectSkillSwitch", path: theirs, name: "their_way", on: false });
    check("... and nothing on it can be changed: no new skill, no new name, no switch", !fs.existsSync(path.join(theirs, ".solder", "skills", "sneaky.md"))
      && JSON.parse(fs.readFileSync(path.join(theirs, ".solder", "project.json"), "utf8")).name === "Shared tooling" && !Object.keys(JSON.parse(fs.readFileSync(path.join(theirs, ".solder", "project.json"), "utf8")).skills || {}).length);
    await panel.onMessage({ type: "projectPreview", path: path.join(T, "not-a-project-" + Date.now()) });
    check("... a folder that isn't a project found in this window can't be opened that way", (await state()).projects.page?.path?.toLowerCase() === path.resolve(theirs).toLowerCase(), (await state()).projects.page?.path);
    await panel.onMessage({ type: "projects" });
    await panel.onMessage({ type: "projectPreview", path: theirs });
    check("... and Read it first beside Use it… on the Projects screen opens the same page", (await state()).projects.page?.preview === true);
    answer = "Use project";
    await panel.addProject(theirs);
    check("... yes puts it on your list, as it was made (nothing in its folder is changed)", panel.projects.has(theirs) && JSON.parse(fs.readFileSync(path.join(theirs, ".solder", "project.json"), "utf8")).name === "Shared tooling");
    panel.useChat(outsider);
    check("... and its chats then get its rules and skills", panel.promptContext(outsider).skills.some((k) => k.name === "their_way") && panel.promptContext(outsider).instructions.some((i) => i.text.includes("Their rules")));

    // ---- skills on and off: everywhere (Settings), and in one project (its page)
    const config = () => vscode.workspace.getConfiguration("solder");
    const ownSkills = path.join(T, "own-skills-" + Date.now());
    fs.mkdirSync(ownSkills, { recursive: true });
    fs.writeFileSync(path.join(ownSkills, "own_way.md"), ["When to use: Doing it my way.", "", "My way.", ""].join("\n"));
    const foldersBefore = config().get("skillsFolders");
    undo.push(() => { fs.rmSync(ownSkills, { recursive: true, force: true }); });
    try {
      await config().update("skillsFolders", [ownSkills], vscode.ConfigurationTarget.Global);
      await config().update("skillsOff", undefined, vscode.ConfigurationTarget.Global);
      const offered = (/** @type {any} */ c) => { panel.useChat(c); return panel.promptContext(c).skills.map((/** @type {any} */ k) => k.name).sort().join(); };
      const switchesIn = () => JSON.stringify(JSON.parse(fs.readFileSync(path.join(mine, ".solder", "project.json"), "utf8")).skills ?? {});
      check("to start with, every skill is on: yours in every chat, the project's in its own", offered(plain) === "own_way" && offered(chat) === "own_way,restore_steps", [offered(plain), offered(chat)]);
      await panel.onMessage({ type: "settings", tab: "skills" });
      await panel.onMessage({ type: "settingsScreen", action: "skillSwitch", name: "own_way" });
      check("a skill switched off in Settings isn't named to the model anywhere, and the setting holds its name", offered(plain) === "" && offered(chat) === "restore_steps"
        && JSON.stringify(config().get("skillsOff")) === '["own_way"]' && panel.settingsScreen.view.skills.find((k) => k.name === "own_way")?.on === false,
        [offered(plain), offered(chat), config().get("skillsOff"), panel.settingsScreen.view.skills]);
      check("... it's still a skill when read by its path (off only means not offered)", panel.tools.needsApproval("read_file", { path: path.join(ownSkills, "own_way.md") }) === null);
      await panel.onMessage({ type: "settingsScreen", action: "close" });
      await panel.onMessage({ type: "projectSkillSwitch", path: mine, name: "own_way", on: true });
      await panel.onMessage({ type: "projects", path: mine });
      s = await state();
      check("switched on in one project, it's offered in that project's chats only; the page says so", offered(plain) === "" && offered(chat) === "own_way,restore_steps"
        && s.projects.page.yours.some((k) => k.name === "own_way" && k.on === true && k.everywhere === false), [offered(plain), offered(chat), s.projects.page.yours]);
      await panel.onMessage({ type: "projectSkillSwitch", path: mine, name: "restore_steps", on: false });
      s = await state();
      check("a project's own skill can be switched off there too", offered(chat) === "own_way" && s.projects.page.skills.some((k) => k.name === "restore_steps" && k.on === false), [offered(chat), s.projects.page.skills]);
      check("... the switches are in the project's own file (so they travel with it), beside its name", switchesIn() === '{"own_way":true,"restore_steps":false}'
        && JSON.parse(fs.readFileSync(path.join(mine, ".solder", "project.json"), "utf8")).name === "decloning", switchesIn());
      await panel.onMessage({ type: "projectSkillSwitch", path: mine, name: "restore_steps", on: true });
      check("... and a switch put back to what the skill is everywhere is taken away", switchesIn() === '{"own_way":true}' && offered(chat) === "own_way,restore_steps", switchesIn());
      await panel.onMessage({ type: "projectSkillSwitch", path: theirs + "-not-mine", name: "own_way", on: false });
      await panel.onMessage({ type: "projectSkillSwitch", path: mine, name: "no_such_skill", on: false });
      check("a switch for a folder that isn't your project, or a skill that isn't there, does nothing", switchesIn() === '{"own_way":true}' && !fs.existsSync(path.join(theirs + "-not-mine", ".solder")));
      await panel.onMessage({ type: "settings", tab: "skills" });
      await panel.onMessage({ type: "settingsScreen", action: "skillSwitch", name: "own_way" });
      check("switched on again in Settings, it's back everywhere and the setting is empty", offered(plain) === "own_way" && !(config().get("skillsOff") || []).length, [offered(plain), config().get("skillsOff")]);
      await panel.onMessage({ type: "settingsScreen", action: "close" });
      await panel.onMessage({ type: "projects" });
    } finally {
      await config().update("skillsFolders", foldersBefore && foldersBefore.length ? foldersBefore : undefined, vscode.ConfigurationTarget.Global);
      await config().update("skillsOff", undefined, vscode.ConfigurationTarget.Global);
    }
    panel.useChat(outsider);

    // ---- export: one zip named after the project, its own files or the whole folder
    {
      const { unzip } = require(path.join(REPO, "src", "docs.js"));
      fs.mkdirSync(path.join(mine, "src"), { recursive: true });
      fs.mkdirSync(path.join(mine, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(mine, "src", "restore.sql"), "RESTORE DATABASE x;\n");
      fs.writeFileSync(path.join(mine, "node_modules", "pkg", "index.js"), "// not ours\n");
      const names = (/** @type {string} */ file) => [...unzip(fs.readFileSync(file), () => true).keys()].sort();
      const own = path.join(T, "decloning-own.solder.zip");
      const all = path.join(T, "decloning-all.solder.zip");
      await panel.onMessage({ type: "projects", path: mine });
      const first = await panel.exportProject(mine, "own", own);
      check("Export, the project's own files: its rules and its .solder folder, under the folder's name", !!first && JSON.stringify(names(own)) === JSON.stringify(
        ["decloning/.solder/project.json", "decloning/.solder/skills/restore_steps.md", "decloning/AGENTS.md"]) && /Exported 3 files/.test(panel.projectsView.notice), [names(own), panel.projectsView.notice]);
      const whole = await panel.exportProject(mine, "all", all);
      check("Export, the whole folder: the code too, but not installed packages", !!whole && names(all).includes("decloning/src/restore.sql") && names(all).includes("decloning/AGENTS.md")
        && !names(all).some((name) => name.includes("node_modules")), names(all));
      check("... and what's in the zip is the files as they are", unzip(fs.readFileSync(all), (name) => name.endsWith("AGENTS.md")).get("decloning/AGENTS.md").toString("utf8") === fs.readFileSync(rules, "utf8"));
      const refused = await panel.exportProject(theirs + "-not-mine", "own", path.join(T, "no.zip"));
      check("a folder that isn't your project isn't exported", refused === null && !fs.existsSync(path.join(T, "no.zip")));
      fs.rmSync(path.join(mine, "node_modules"), { recursive: true, force: true });
      await panel.onMessage({ type: "projects" });
    }

    // ---- light edits: the name; and removing it from your list
    await panel.onMessage({ type: "projectRename", path: mine, name: "SQL decloning" });
    s = await state();
    check("renaming saves the name in the project's own file", JSON.parse(fs.readFileSync(path.join(mine, ".solder", "project.json"), "utf8")).name === "SQL decloning"
      && s.projects.projects.some((p) => p.name === "SQL decloning"), s.projects.projects.map((p) => p.name));
    await panel.onMessage({ type: "projectRename", path: mine, name: "  " });
    check("... an empty name is refused, with why", /Give the project a name/.test(panel.projectsView.notice));
    asked.length = 0;
    answer = "Remove";
    await panel.removeProject(mine);
    s = await state();
    check("Remove takes it off your list after asking, leaves its folder alone, and its chats go to other chats", !panel.projects.has(mine) && fs.existsSync(skillFile) && fs.existsSync(rules)
      && /Remove "SQL decloning" from your projects\?/.test(asked[0]?.text || "") && s.projects.other.some((c) => c.title === "Restore the copy"), [asked, s.projects.other]);
    panel.useChat(chat);
    check("... and they stop getting its skills", !panel.promptContext(chat).skills.some((k) => k.name === "restore_steps"));

    // ---- an organization that sets the skills leaves no room for a project's
    panel.useChat(outsider);
    policy.apply(new Map([["skillsfolders", [path.join(T, "no-such-org-skills")]]]), "");
    panel.useChat(outsider);
    check("with the skills set by your organization, a project's skills aren't offered", !panel.promptContext(outsider).skills.some((k) => k.name === "their_way"));
    policy.apply(new Map(), "");
  } finally {
    for (const back of undo) back?.();
    policy.apply(new Map(), "");
    policy.refresh = refresh;
    for (const dir of [mine, theirs, outside]) fs.rmSync(dir, { recursive: true, force: true });
  }
}
