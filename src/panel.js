// @ts-check
"use strict";
/**
 * The chat panel: a webview in Solder's side bar view, and the controller behind it. The webview holds
 * no truth: it renders the state posted here (rebuilt from the saved chat) plus streamed text.
 */
const vscode = require("vscode");
const { config: solderSettings, policy, readOnly, automaticMemory, brainFolder, brainRecall, brainAutoReview, brainEmbed, notifyWhenAway, autoPreview, allowChanges, modelAllowed, embeddingAllowed, isConfigured, MODEL_FILTER_BROKEN, READ_ONLY_UNREAD } = require("./config.js");
const { laneOf, assistTwin, toolTwin, bestModel } = require("./lanes.js");
const { IMAGE_TOKENS, IMAGE_TOKENS_LOW, MAX_IMAGE_BYTES, fromDataUrl, keepImage, imageUrl, pruneImages, imageLabel } = require("./images.js");
const fs = require("node:fs");
const crypto = require("node:crypto");
// Identify a connection without retaining the client or credentials in completed workers.
const workerRoutes = new WeakMap();
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { writeZip } = require("./zip.js");
const { exportGuard } = require("./export-guard.js");
const { powershellWrap } = require("./paste.js");
const { stripAnsi, createCapture, boundedAppend, boundedText, truncateOutput, cleanCommandLine, parseBufferCapture, formatTerminalText, terminalLabel, terminalLimits, extractErrorSummary } = require("./terminal.js");
const { isPreviewablePath, isLocalhostUrl, extractLocalhostUrls, shortHostLabel, previewChipLabel, formatPreviewErrors } = require("./preview.js");
const { PreviewHost } = require("./preview-host.js");
const { VisualPreview, visualRequest, selectionChip } = require("./visual-preview.js");
const { routeKey, imageSupport, selected, STALE } = require("./visual.js");
const { Engine, allowsDelegation, allowsWorkerHistory, offersDelegation, CacheDiscount, labelOf, parseArguments, tokenReport, removeTurn, laterMessages, EFFORT_LEVELS, effortOf, promptCachingOf, effectiveCacheDiscount, pinnedPrefixOf, DEFAULT_COMPACT_AT_TOKENS, CACHED_COMPACT_AT_TOKENS, DEFAULT_MAX_ROUNDS, CACHED_MAX_ROUNDS } = require("./engine.js");
const { PathLock, RunRegistry } = require("./runs.js");
const { SubagentPool, runSubagent, resolveSubagentScope } = require("./subagents.js");
const coordination = require("./coordination.js");
const { GatewayClient, GatewayError } = require("./gateway.js");
const { testPlan, trustedRuntime, executeTests, TestPermissions } = require("./test-runner.js");
// Called through the module object at each use, never destructured, so one module stays the single source of plans.
const commandRunner = require("./command-runner.js");
const asks = require("./asks.js");
const { TESTS, RUN, systemPrompt, toolDefinitions, RESULTS, SUBAGENT, STARTERS, WORKFLOWS, SELECTION, TERMINAL, PREVIEW, SKILL, CONTEXT, TEXTS } = require("./prompt.js");
const { ChatStore, adoptChats } = require("./store.js");
const { BrainService, validateBrainFolderOverlapAsync } = require("./brain-service.js");
const { BrainWiki } = require("./brain-wiki.js");
const { SavedKey, gatewayOf } = require("./key.js");
const { netChanges } = require("./review.js");
const { WorkspaceTools, TrashFailed, plainNames, ownFile, ownFileAsync, validGitRef, realPath, normalizeRealPath, sameTargetPath, within } = require("./tools.js");
const { SetupWizard } = require("./setup.js");
const { SettingsScreen } = require("./settings.js");
const { Log } = require("./log.js");
const { MAX_SKILLS, offered, offNames, switchedOn, listSkillsAsync } = require("./skills.js");
const { WorkerSlot } = require("./worker.js");
const { ProjectList, projectPrompt, projectPromptAsync, projectSwitches, setProjectSwitch, findProjects, exportEntries, projectLabel, projectLabelAsync, readProject, createProject, renameProject, nearestProject, isProject, projectKey, skillsFolder, ownSkillsFolder } = require("./projects.js");
const { documentText, isOffice, decodeText, withoutSignatures, meaningFloor } = require("./docs.js");
const os = require("node:os");
/** The pets' names (the panel's own script, media/pet.js, has the pets), and where your choice of one is kept. */
const PET_NAMES = /** @type {string[]} */ (require("../media/pet.js").NAMES);
/** Each pet's own name ("Bit"), for the Command Palette. */
const PET_TITLES = /** @type {Record<string, string>} */ (Object.fromEntries(Object.entries(require("../media/pet.js").PETS).map(([key, p]) => [key, /** @type {any} */ (p).name])));
const PET_KEY = "solder.pet";
const CACHE_DISCOUNT_KEY = "solder.cacheDiscount";
/** Maximum simultaneous Tool-lane chats per window; Assist-lane runs do not count toward this cap. */
const MAX_CONCURRENT_RUNS = 4;

const READ_ONLY_LOCKED = "Your organization keeps Solder in read-only mode, so it can't change files.";
/** An image with an Assist model: they read text only. */
const IMAGES_NEED_TOOLS = "This chat's model is an Assist model, which reads text only: switch to a Tool model to send an image.";
const IMAGES_NEED_TOOLS_SHORT = "images need a Tool model (Assist models read text only)";
/** Attachments: the most with one message, and the biggest read at all (inline budget is MAX_INLINE_CHARS / CACHED_INLINE_CHARS). */
const MAX_ATTACHMENTS = 10;
const MAX_MESSAGE_IMAGE_BYTES = 5_000_000;
const MAX_ATTACH_BYTES = 20_000_000;
/** The longest paste taken at all. */
const MAX_PASTE_CHARS = 400_000;
/**
 * What's attached goes whole with the message up to this much text in all. Past it, the rest goes by its path (a
 * paste is saved first), for the model to read the lines it needs: whole text is sent again with every step of the
 * task, so 400,000 characters of log would cost about 100,000 tokens a step.
 */
const MAX_INLINE_CHARS = 40_000;
/** Wider inline attachment budget when prompt caching is active (paid uncached once, cached on later steps). */
const CACHED_INLINE_CHARS = 80_000;
/** Saved pastes are kept this long (a chat older than that has long been summarised). */
const PASTES_KEPT_MS = 90 * 24 * 60 * 60 * 1000;

let attachmentCount = 0;
function attachmentId() {
  return "a" + (++attachmentCount).toString(36) + Date.now().toString(36);
}

/** Image files the paperclip takes (pasted images can be anything the panel can draw: it makes them PNG or JPEG). */
const IMAGE_FILE = /\.(png|jpe?g)$/i;

/** @param {any[]} list */
function remainingImageBytes(list) {
  return list.reduce((left, a) => left - (a.kind === "image" ? Number(a.bytes) || 0 : 0), MAX_MESSAGE_IMAGE_BYTES);
}

/** The paperclip compares ordinary images by content and other files by path.
 * Separate pastes have no file identity. @param {any} a */
function attachmentKey(a) {
  if (a.kind === "image" && a.file) return "image:" + a.file;
  if ((a.kind === "file" || a.kind === "path") && a.full) return "path:" + String(a.full).toLowerCase();
  return "";
}

/** Non-blocking file/folder existence check for workspace and network-share paths. @param {string} file */
async function fileExistsAsync(file) {
  try { await fs.promises.access(file); return true; } catch { return false; }
}

/** Resolve links/junctions asynchronously, matching `ownFile`'s realpath semantics. @param {string} target */
async function realFolderPathAsync(target) {
  return fs.promises.realpath(target);
}

/** Skill deletion only asks for the Recycle Bin. A failed request may already have changed the file.
 * @param {string} file */
async function recycleSkill(file) {
  try {
    await vscode.workspace.fs.delete(vscode.Uri.file(file), { useTrash: true });
    return true;
  } catch {
    vscode.window.showInformationMessage("Could not move the skill to the Recycle Bin. Check the file before trying again.");
    return false;
  }
}

/** Async variant of `tools.skillsFolders(given)` so Settings UI never stats share folders synchronously. @param {unknown} given */
async function skillsFoldersAsync(given) {
  const raw = Array.isArray(given) ? given : [];
  /** @type {string[]} */
  const resolved = [];
  for (const item of raw) {
    const text = typeof item === "string" ? item : item && typeof item === "object" ? String(/** @type {any} */ (item).path ?? "") : "";
    if (!text.trim()) continue;
    const full = path.resolve(text.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
    if (!resolved.some((folder) => folder.toLowerCase() === full.toLowerCase())) resolved.push(full);
  }
  if (!resolved.length) return [];
  const flags = await Promise.all(resolved.map(async (full) => {
    try { return (await fs.promises.stat(full)).isDirectory(); } catch { return false; }
  }));
  return resolved.filter((_, idx) => flags[idx]);
}

/** An attachment's chip: "app.log · 320 lines", "Pasted · 132 lines", "Terminal · npm test · exit 1 · 42 lines", "Pasted image · 1920×1080". @param {any} a */
function attachmentLabel(a) {
  if (a.kind === "image") return imageLabel(a);
  if (a.kind === "terminal") return a.label || terminalLabel({ command: a.command, exitCode: a.exitCode, lines: a.lines, selection: !!a.selection });
  if (a.kind === "preview") return a.label || previewChipLabel(a.name || "preview", []);
  return `${a.name} · ${a.lines.toLocaleString("en-US")} line${a.lines === 1 ? "" : "s"}`;
}

/** A code fence longer than any run of backticks in the text, so the text can't end it. @param {string} text */
function fenceFor(text) {
  const longest = (String(text).match(/`+/g) || []).reduce((most, run) => Math.max(most, run.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

/** What a new instruction file starts with (Settings → Rules → Create): what it's for, to be written over. */
const INSTRUCTIONS_STARTER = `# Project instructions

Solder reads this file at the start of every chat in this folder. Write what it should always know about this
project, in plain words, then delete these lines. For example:

- What this project is, in a sentence or two.
- The languages and versions it must work with.
- How it's laid out, and what must not be changed.
- How you want changes made: style, naming, comments.
`;


/**
 * Where your skills go when you haven't chosen a folder: %APPDATA%\Solder\skills on Windows (it roams with your
 * profile), ~/.solder/skills elsewhere. The guided setup makes it.
 */
const DEFAULT_SKILLS = () => process.env.APPDATA ? path.join(process.env.APPDATA, "Solder", "skills") : path.join(os.homedir(), ".solder", "skills");

/** A skill's file name from what was typed: lowercase words joined by underscores, .md. @param {string} text */
function skillFileName(text) {
  return String(text).trim().toLowerCase().replace(/\s+/g, "_") + ".md";
}

/** Why a new skill's name won't do, or null. @param {string} text @param {string} folder */
function skillNameProblem(text, folder) {
  const name = skillFileName(text).slice(0, -3);
  if (!name) return "Give it a name.";
  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(name)) return "Letters, digits, spaces, - and _ only (up to 60), like powershell scripts.";
  if (fs.existsSync(path.join(folder, name + ".md"))) return "There's already a skill with that name.";
  return null;
}

const KEY = "solder.apiKey";
/** Pending project chat handoff across a VS Code folder open or single→multi-root extension host restart. */
const PENDING_CHAT_KEY = "solder.pendingChat";
const PENDING_CHAT_TTL_MS = 120_000;
/** The multi-line paste warning's second button: paste, and no more warnings in that chat. */
const PASTE_UNASKED = "Paste, and don't ask again in this chat";
/** Messages from the panel that act on the open chat: it's brought up to date first (see syncChat). */
const ON_THE_CHAT = new Set(["starter", "command", "chatAction", "moveChatProject", "switch-and-resume", "resume", "rename", "editMessage", "deleteMessage",
  "delete", "model", "effort", "undo", "undoTask", "review", "reviewTask", "attach", "attachPaste", "attachImage", "attachTerminal", "terminalAction", "previewAction", "folder", "clearFolder"]);
const CHANGE_ACTION = new Set(["undo", "undoTask", "review", "reviewTask"]);
/** Of those, the ones that name a message or a step by its place in the chat. */
const BY_PLACE = new Set(["editMessage", "deleteMessage", ...CHANGE_ACTION]);
const MAX_SELECTION_CHARS = 12_000;
const SHOWN_OUTPUT_CHARS = 6_000;
/** Cached display metadata per immutable tool-call object so rebuilding `items()` skips repeated JSON.parse calls.
 * @type {WeakMap<any, {label: string, path: string, explanation?: string, command?: string, commandPreview?: string, cwd?: string}>} */
const callMetaCache = new WeakMap();

/** Compact single-line preview of a command (first line + ellipsis for multiline) for compact step rows. @param {string} command */
function compactCommandPreview(command) {
  const normalized = commandRunner.normalizeCommand(command);
  if (!normalized) return "";
  const lines = normalized.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const first = lines[0].replace(/\s+/g, " ");
  const max = 88;
  if (first.length > max) return first.slice(0, max - 1).trimEnd() + "…";
  return lines.length > 1 ? first + " …" : first;
}

/** Parse and cache immutable tool-call display metadata (including normalized `run` explanation and command preview). @param {any} call */
function callMetaOf(call) {
  let meta = callMetaCache.get(call);
  if (meta) return meta;
  let args = parseArguments(call.function.name, call.function.arguments, false).args;
  // Preserve readable command labels for pre-0.11.0 saved chats ({ program, args, cwd }) or malformed calls without relaxing live validation.
  if (call.function.name === "run" && !args.command) {
    try {
      const legacy = JSON.parse(call.function.arguments);
      if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) args = legacy;
    } catch { /* keep empty args */ }
  }
  if (call.function.name === "run") {
    const explanation = commandRunner.normalizeExplanation(args.explanation);
    const command = typeof args.command === "string" && args.command.trim()
      ? commandRunner.normalizeCommand(args.command)
      : [args.program, ...(Array.isArray(args.args) ? args.args : [])].filter((word) => typeof word === "string").join(" ").trim();
    const cwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    meta = {
      label: labelOf(call.function.name, args),
      path: "",
      ...(explanation ? { explanation } : {}),
      ...(command ? { command, commandPreview: compactCommandPreview(command) } : {}),
      ...(cwd ? { cwd } : {}),
    };
  } else {
    meta = { label: labelOf(call.function.name, args), path: args.path || "" };
  }
  callMetaCache.set(call, meta);
  return meta;
}

/**
 * Derive compact human-readable final status and outcome category for a settled `run` step from existing
 * message metadata and content (no extra persisted fields).
 * @param {any} summary @param {boolean} failed @param {any} content @param {any} invocation
 * @returns {{outcome: "ok"|"failed"|"timeout"|"stopped"|"declined"|"unknown"|"skipped", status: string, detached: boolean}}
 */
function describeRunOutcome(summary, failed, content, invocation) {
  const raw = String(summary || "").trim().replace(/ · with your note$/, "");
  const text = String(content || "");
  const detached = text.includes("detached background process may still be running");
  const repeat = !!invocation?.repeat;
  /** @type {"ok"|"failed"|"timeout"|"stopped"|"declined"|"unknown"|"skipped"} */
  let outcome = failed ? "failed" : "ok";
  let status = failed ? "Failed" : "Done";
  const exitMatch = /^Command · exit (-?\d+)\b/.exec(raw);
  if (raw === "Command declined" || /^Declined\b/i.test(raw)) {
    outcome = "declined";
    status = "Declined";
  } else if (raw === RUN.timeout || /timed out/i.test(raw)) {
    outcome = "timeout";
    status = "Timed out";
  } else if (raw.startsWith("Not run:") && text.startsWith(TEXTS.notRunStopped)) {
    outcome = "skipped";
    status = "Not run";
  } else if (raw === RUN.stopped || raw === "Command stopped" || / · stopped$/i.test(raw) || text.startsWith(TEXTS.notRunStopped) || /stopped by the user/i.test(raw)) {
    outcome = "stopped";
    status = "Stopped";
  } else if (raw === "Command result unknown" || text.startsWith(RUN.unknown)) {
    outcome = "unknown";
    status = "Result unknown";
  } else if (raw === RUN.limit || /exceeded 2 MiB/i.test(raw)) {
    outcome = "failed";
    status = "Stopped · 2 MiB limit";
  } else if (raw === RUN.start) {
    outcome = "failed";
    status = "Couldn't start shell";
  } else if (raw === RUN.capture) {
    outcome = "failed";
    status = "Output capture failed";
  } else if (raw === RUN.interrupted) {
    outcome = "failed";
    status = "Ended without exit code";
  } else if (raw === "Command not run after your message" || text.startsWith(RUN.skippedAfterSteer)) {
    outcome = "skipped";
    status = "Skipped · new message";
  } else if (text.startsWith(RUN.skippedAfterDecline)) {
    outcome = "skipped";
    status = "Skipped · earlier declined";
  } else if (raw === RUN.problems.folder.summary) {
    outcome = "failed";
    status = "Folder unavailable";
  } else if (raw === RUN.problems.invalid.summary) {
    outcome = "failed";
    status = "Invalid request";
  } else if (/^Not run \(plan\/review\)/i.test(raw)) {
    outcome = "skipped";
    status = "Not run · plan/review";
  } else if (raw === "Command not run" || /^Not run\b/i.test(raw)) {
    outcome = "skipped";
    status = "Not run";
  } else if (exitMatch) {
    const code = Number(exitMatch[1]);
    if (code === 0 && !failed) {
      outcome = "ok";
      status = "Done";
    } else {
      outcome = "failed";
      status = `Failed · exit ${code}`;
    }
  } else if (!failed) {
    outcome = "ok";
    status = "Done";
  } else if (raw) {
    status = raw.length > 60 ? raw.slice(0, 59).trimEnd() + "…" : raw;
  }
  if (repeat && outcome !== "declined" && outcome !== "skipped") status += " · remembered";
  if (detached) status += " · background process may still be running";
  return { outcome, status, detached };
}

/** Outcomes of unsuccessful tool steps outside the command runner. Use the
 * original summary before a test label is prefixed. @param {string} summary @param {string} text */
function inactiveStep(summary, text) {
  const raw = String(summary || "").trim().replace(/ · with your note$/, "");
  if (/^(Not run|Tests not run)\b/.test(raw) || text.startsWith(TEXTS.notRunStopped) ||
      text.startsWith(RUN.skippedAfterDecline) || text.startsWith(RUN.skippedAfterSteer)) return "skipped";
  if (/^(Declined|Tests declined)\b/.test(raw)) return "declined";
  if (/ · stopped$/.test(raw) || raw === TESTS.stopped || raw === "Stopped" || /: Stopped\.$/.test(raw) || text.startsWith(TEXTS.stoppedRunning)) return "stopped";
}

const TRANSCRIPT_WINDOW = 40;
const TRANSCRIPT_STEP = 40;
const WINDOW_STRIDE = 20;

/**
 * Compute the stepped visible tail slice of top-level transcript items so pre-compaction turns aren't cloned
 * over IPC on every step and new steps append without shifting earlier elements.
 * @param {any[]} allItems @param {number} [extraShown]
 */
function visibleItemsSlice(allItems, extraShown = 0) {
  const total = Array.isArray(allItems) ? allItems.length : 0;
  if (!total) return { start: 0, hidden: 0, slice: [] };
  if (extraShown === Infinity) return { start: 0, hidden: 0, slice: allItems };
  let lastCompact = -1;
  for (let i = total - 1; i >= 0; i--) {
    if (allItems[i]?.kind === "note" && allItems[i].summary) { lastCompact = i; break; }
  }
  const rawStart = Math.max(0, total - TRANSCRIPT_WINDOW);
  const stepped = Math.floor(rawStart / WINDOW_STRIDE) * WINDOW_STRIDE;
  const baseStart = lastCompact >= 0 ? Math.max(lastCompact, stepped) : stepped;
  let start = Math.max(0, baseStart - Math.max(0, extraShown));
  if (start <= 2) start = 0;
  return { start, hidden: start, slice: start ? allItems.slice(start) : allItems };
}

/** How often the organisation's policy is read again. */
const POLICY_MS = 30 * 60_000;
/** The least time a failed automatic summary's notice stays up before thinking or the reply's words replace it. */
const COMPACT_NOTICE_MS = 5_000;
const COMPACT_FAILED_STATUS = "Couldn't summarise the older part of this chat; sending it as it is.";

/** Release the lock for the decision. Only the failed item gets this
 * choice, even in Undo all. Reacquire and check the original stamp.
 * @param {SolderPanel} panel @param {any} chat @param {any} change @param {string[]} locks
 * @param {()=>boolean} current @param {()=>Promise<boolean>} apply */
async function undoLocked(panel, chat, change, locks, current, apply) {
  try { return await panel.pathLock.withPaths(locks, apply); }
  catch (error) {
    if (!(error instanceof TrashFailed) || !current()) throw error;
    const buttons = ["Retry Recycle Bin"];
    if (error.identity) buttons.push("Delete permanently");
    const detail = change.path + "\n\nThe item may be in use or this drive may not support the Recycle Bin. Retry now or cancel and try Undo later."
      + (error.identity ? " Permanent deletion bypasses the Recycle Bin and cannot be undone." : "");
    const pick = await vscode.window.showWarningMessage("Could not move " + change.shown + " to the Recycle Bin.",
      { modal: true, detail }, ...buttons);
    if (!pick || !buttons.includes(pick)) return false;
    return panel.pathLock.withPaths(panel.tools.undoLocks(change), async () => {
      if (!current() || panel.isChatBusy(chat.id)) return false;
      await panel.tools.undo(change, { force: error.force, confirmed: error.confirmed, retry: error, permanent: pick === "Delete permanently" });
      return true;
    });
  }
}

class SolderPanel {
  /** @param {vscode.ExtensionContext} context */
  /** @param {vscode.ExtensionContext} context @param {{appendLine: (line: string) => void}} [channel] */
  constructor(context, channel = { appendLine() {} }) {
    this.context = context;
    this.log = new Log(channel);
    this.tools = new WorkspaceTools(context);
    // Chats live in the global storage, each with its home folder: a window shows its folders' chats.
    this.store = new ChatStore(context.globalStorageUri.fsPath, { homes: () => this.tools.roots(),
      homeOf: (/** @type {any} */ chat) => (chat.folder && path.isAbsolute(chat.folder) && this.tools.rootOf(chat.folder)) || this.tools.root() });
    this.store.pinnedIds = () => [this.chat?.id, ...this.runs.ids()].filter(Boolean);
    if (context.storageUri) {
      try { adoptChats(context.storageUri.fsPath, this.store, this.tools.root()); } catch { /* the old ones stay where they were */ }
    }
    /** Active per-chat runs keyed by chat id (Tool-lane runs capped at MAX_CONCURRENT_RUNS; Assist runs uncapped). */
    this.runs = new RunRegistry({ maxRuns: MAX_CONCURRENT_RUNS });
    /** Shared abort-aware queues for ephemeral delegated subagents (Assist scouts + Tool-lane workers). */
    this.subagents = new SubagentPool();
    /** Active delegated child runs keyed by synthetic `sub_*` id (stopped on dispose; separate from chat list cap). @type {Map<string, any>} */
    this.childRuns = new Map();
    /** Serializes overlapping mutating file calls (and Undo) across concurrent runs while leaving reads parallel. */
    this.pathLock = new PathLock();
    /** @type {vscode.WebviewView | null} */
    this.view = null;
    /** @type {any} */
    this._chat = Engine.newChat();
    /** @type {GatewayClient|null} */
    this.listedClient = null;
    /** @type {{id: string, name: string, route?: string, vision?: boolean}[]} */
    this.models = [];
    this.modelsProblem = "";
    /** @type {{ on: boolean, pet: string, corner: boolean } | null} the pet as last set in this window (see pet()) */
    this.petChoice = null;
    /** Most recent banner error/pause/stop state per chat id. @type {Map<string, any>} */
    this.errors = new Map();
    /** Background interactive chats that finished since they were last opened, newest first. @type {Array<{id: string, title: string}>} */
    this.awayDone = [];
    /** Latest reported output token count per chat id (shown for that chat only). @type {Map<string, number>} */
    this.lastAnswers = new Map();
    /** @type {Map<string, "done" | "error">} away chats that finished or failed since you last opened them */
    this.unreadChats = new Map();
    /** Failed automatic summaries by chat, kept across runs (each run has its own engine). @type {Map<string, any>} */
    this.compactHolds = new Map();
    /** Monotonic counter bumped on in-place transcript changes (undo, sync, edits, engine events) for `items()` caching. */
    this._itemsGen = 0;
    /** Last built `items()` payload keyed by transcript fingerprint. @type {{key: string, items: any[]}} */
    this._itemsCache = { key: "", items: [] };
    /** Last transcript fingerprint delivered to the current webview (omits `items` over IPC when unchanged). @type {{view: any, key: string, hidden?: number} | null} */
    this._postedItems = null;
    /** Extra earlier top-level items requested by "Show earlier" for the currently open chat. */
    this._itemsExtra = 0;
    /** Whether a state/live update was deferred while the webview view was hidden. */
    this._dirtyPost = false;
    this._dirtyLive = false;
    /** Chat id and length of `run.live` already delivered to the active webview, plus delta-coalescing timer. */
    this._livePostedChatId = "";
    this._livePostedLen = 0;
    /** @type {any} */
    this._liveTimer = null;
    /** Last `{file, selection}` payload posted by `postEditor()` to skip identical cursor-move redraws. */
    /** @type {{inputs: any[], id: string} | undefined} */
    this._composer = undefined;
    this._editorVersion = "";
    this._lastEditorKey = "\0";
    /** Display only. Keep this queue separate from searches and prompt construction.
     * @type {{key:string, view:any, project:any, pending?:Promise<void>} | null} */
    this._projectPageCache = null;
    /** @type {WorkerSlot | undefined} */
    this._projectReader = undefined;
    /** @type {AbortController | undefined} */
    this._pageRead = undefined;
    /** Last terminal Solder pasted into, so the next command finished there auto-feeds its output back as a chip. @type {{terminal: vscode.Terminal, at: number, code: string} | null} */
    this._pastedTerminal = null;
    /** Most recent command completed in VS Code's integrated terminal (via Terminal Shell Integration). @type {any} */
    this.lastTerminal = null;
    /** Active terminal executions streaming chunks via `execution.read()`. @type {WeakMap<any, {buf: any, done: Promise<void>, fromPaste: boolean, command: string, confidence: number, cwd: string, terminal: any}>} */
    this._terminalRuns = new WeakMap();
    /** Live loopback dev servers detected from running terminal executions (`execution → { url, label, terminal }`). @type {Map<any, {url: string, label: string, terminal: any}>} */
    this._liveServers = new Map();
    /** Most recent live loopback dev server (synced from `_liveServers`). @type {{url: string, label: string, execution: any, terminal: any} | null} */
    this.activeServer = null;
    /** Serialized clipboard borrow queue so paste / terminal selection / buffer fallback never clobber each other. @type {Promise<void>} */
    this._clipboardQueue = Promise.resolve();
    /** Monotonic SCM commit-message generation counter per repo root. @type {Map<string, number>} */
    this._scmGen = new Map();
    /** Monotonic chat-search sequence counter so obsolete async search replies are suppressed. */
    this._searchSeq = 0;
    /** Managed Live Preview webview + Integrated Browser handoff. */
    this.preview = new PreviewHost({
      extensionUri: context.extensionUri,
      onErrors: (info) => this.attachPreviewErrors(info, { auto: true }),
      onClean: (info) => this.clearAutoPreviewErrors(info.full),
      log: (line) => this.log.write(line),
    });
    /** @type {any} */
    this.credits = null;
    this.cacheDiscount = this._loadCacheDiscount();
    /** The project folders you use (being on the list is your yes to a project's rules and skills). */
    this.projects = new ProjectList(path.join(context.globalStorageUri.fsPath, "projects.json"));
    this.brainService = new BrainService(vscode, this, () => policy.gate());
    /** @type {{page: string, preview?: boolean, skillForm: boolean, notice: string, noticeKind: string} | null} the Projects screen, when it's open */
    this.projectsView = null;
    /** @type {Map<string, {name: string, at: number, missing:boolean, pending?:Promise<void>}>} */
    this.projectNames = new Map();
    this.testPermissions = new TestPermissions();
    this.testEpoch = 0;
    /** Working folders, in lower case, whose refusal by the test runner was already explained. @type {Set<string>} */
    this.testFolderWarned = new Set();
    /** @type {AbortController | undefined} */
    this.runningTest = undefined;
    /** General commands remembered per chat, separately from tests: one never stands in for the other. In memory only. */
    this.runPermissions = new TestPermissions();
    this.runEpoch = 0;
    /** The command each chat started, by that chat's id, until it ends. @type {Map<string, AbortController>} */
    this.runningCommands = new Map();
    /** @type {{at: number, items: {path: string, name: string}[]} | null} */
    this.foundCache = null;
    /** The look for projects in this window that's under way, if one is. @type {Promise<void> | null} */
    this.foundScan = null;
    /** What the last look found, shown while the next is under way. @type {{path: string, name: string}[]} */
    this.foundLast = [];
    /** @type {Map<string, any[]>} by chat: a chat's unsent attachments are its own, and go nowhere else */
    this.drafts = new Map();
    /** @type {Map<string, any>} */
    this.draftReceipts = new Map();
    /** @type {Set<string>} */
    this.submitting = new Set();
    /** @type {Set<string>} */
    this.editing = new Set();
    /** @type {Map<string, any>} */
    this.draftChats = new Map();
    /** @type {Set<string>} */
    this.composerDrafts = new Set();
    /** @type {Map<string, any>} */
    this.draftReplies = new Map();
    /** Returned messages replayed after a held Send, so a second held Send can tell the webview missed them. @type {WeakSet<object>} */
    this.replayedReplies = new WeakSet();
    /** The panel page's folder, for loading the page again. @type {vscode.Uri | undefined} */
    this._media = undefined;
    /** Your key, which goes only to the gateway it was saved for (your organization's address takes it along). */
    this.savedKey = new SavedKey(context.secrets, KEY, () => ({ endpoint: String(solderSettings().get("endpoint", "") || ""), trusted: policy.locked("endpoint") }));
    this.setup = new SetupWizard(context, this.savedKey, () => this.post(), { skills: () => this.skillsOffered().length,
      // Your skills folder, ready (and in the setting) once setup is done, so New skill and /skill need no folder picking.
      skillsHome: async () => {
        if (policy.locked("skillsFolders") || this.skillsFolder()) return;
        try { fs.mkdirSync(DEFAULT_SKILLS(), { recursive: true }); await this.addSkillsFolder(DEFAULT_SKILLS()); } catch { /* made later, when it's needed */ }
      } });
    // Docs search by meaning: embeddings from the same gateway, and what they cost in the log (credits flow back to the status bar).
    this.tools.embedder = async (/** @type {string} */ model, /** @type {string[]} */ input, /** @type {AbortSignal | undefined} */ signal, once = false) => {
      const client = this.client();
      try {
        const result = await client.embed({ model, input, signal, once });
        if (client === this._client && result.credits) { this.credits = result.credits; this.updateStatusBar(); }
        return result;
      } catch (error) {
        const e = /** @type {any} */ (error);
        if (client === this._client && e?.exhausted) {
          this.credits = e.credits || (this.credits ? { ...this.credits, remaining: 0 } : null);
          this.updateStatusBar();
        }
        throw error;
      }
    };
    this.tools.pauseEmbedding = () => this.runs.countedSize() > 0 || [...this.childRuns.values()].some((c) => c.counted);
    this.tools.isExhausted = () => !!this.credits && this.credits.remaining === 0;
    this.tools.onDocsLog = (/** @type {string} */ line) => this.log.write(line);
    // A big embedding run waits in Settings → Docs / RAG, where Start is: said once, with the way there.
    this.tools.onEmbedWaiting = (/** @type {number} */ passages, /** @type {number} */ tokens) => {
      this.post();
      vscode.window.showInformationMessage(`Solder: ${passages.toLocaleString("en-US")} passages of your docs are waiting to be embedded for search by meaning (about ${compact(tokens)} tokens, sent once). Start it in Settings → Docs / RAG when you're ready.`, "Open Settings")
        .then((pick) => { if (pick) { this.projectsView = null; this.settingsScreen.open("docs"); } });
    };
    this.settingsScreen = new SettingsScreen(context, this.savedKey, { models: () => this.models, docs: () => this.tools.docsState(),
      skills: () => this.skillsAsync(), skillsHome: () => this.skillsHomeAsync(), newSkill: () => this.newSkill(), interviewSkill: () => this.interviewSkill(), createSkill: (/** @type {string} */ name, /** @type {string} */ when) => this.createSkill(name, when),
      deleteSkill: (/** @type {string} */ name) => this.deleteSkill(name), orgSkillsFolders: () => this.tools.skillPaths(policy.orgSkills()),
      policyChanged: () => { this.policyChanged(); },
      testEmbedding: async (/** @type {string} */ model) => {
        const text = "A test passage from Solder's settings.";
        const locked = policy.locked("embedDailyBudget");
        const budget = this.tools.embedFree() && !locked ? null : this.tools.embedBudget();
        const estimate = Math.ceil(text.length / 4);
        const settle = budget?.reserveSearch(this.tools.embedBudgetSetting(), estimate, locked);
        if (budget && !settle) throw new Error("Not enough embedding budget for a test. Check Daily budget.");
        let used = 0;
        try {
          const { vectors, tokens } = await this.tools.embedder(model, [text], AbortSignal.timeout(8000), true);
          used = Number.isSafeInteger(tokens) && tokens > 0 ? tokens : estimate;
          return { dims: vectors[0].length, tokens };
        } catch (error) {
          const billed = /** @type {any} */ (error)?.tokens;
          if (Number.isSafeInteger(billed) && billed > 0) used = billed;
          throw error;
        } finally { settle?.(used); }
      },
      refreshDocs: () => this.tools.refreshDocs(),
      startEmbedding: () => this.tools.startEmbedding(), stopEmbedding: () => this.tools.stopEmbedding(),
      raiseEmbedBudget: () => this.tools.raiseEmbedBudget(),
      clearEmbedRaise: () => this.tools.embedBudget().raiseToday(null),
      instructions: () => this.instructionsStatusAsync(), openInstructions: () => this.openInstructions(), refreshModels: () => this.refreshModels(),
      onBrainEnabled: async () => { await this.brainService.ensureEndpointConsent(true); this.memoryChanged(); },
      confirmBrainEmbed: () => this.brainService.confirmEmbedConsent(),
      validateBrainFolder: async (/** @type {string} */ folder) => {
        await validateBrainFolderOverlapAsync(folder, this.context.globalStorageUri.fsPath);
        await new BrainWiki(folder, { writable: false }).validateFolderAsync();
      },
      cacheDiscount: () => this.cacheDiscount?.state ?? null,
      visible: () => this.view?.visible !== false }, () => this.post());
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBar.command = "solder.focus";
    context.subscriptions.push(this.statusBar);
    // Idle Engine helper used for read-only calculations such as switchAdvice(); active turns run on per-chat Engines.
    this.engine = new Engine({ client: { reply: (/** @type {any} */ request) => this.replyFor(null, request) },
      host: this.host(), settings: () => this.settings(), onEvent: (event) => this.onEvent(event) });
    if (!this.consumePendingChat()) this.chat = this.firstReadableChat() ?? this.chat;
    this.useChat(this.chat);
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.postEditor()),
      // Back in this window: a chat another window went on with shows its newer turns before anything is typed.
      vscode.window.onDidChangeWindowState(state => {
        if (!state.focused) return;
        const updated = this.syncChat() !== "same";
        if (updated) this.post();
        this.brainService?.scheduleIdleReview();
        if (this.settingsScreen?.view) {
          if (this.settingsScreen._activeTab === "skills") this.settingsScreen.refreshSkills().catch(() => {});
          else if (this.settingsScreen._activeTab === "rules") this.settingsScreen.refreshInstructions().catch(() => {});
        }
      }),
      vscode.window.onDidChangeTextEditorSelection(() => this.postEditor()),
      ...(typeof vscode.workspace.onDidChangeTextDocument === "function"
        ? [vscode.workspace.onDidChangeTextDocument((event) => {
            const active = vscode.window.activeTextEditor;
            if (active && event.document === active.document && (!active.selection.isEmpty || this._lastEditorHadSelection)) this.postEditor();
          })] : []),
      ...(typeof vscode.workspace.onDidChangeWorkspaceFolders === "function"
        ? [vscode.workspace.onDidChangeWorkspaceFolders(() => {
            this.subagents.threads.clear();
            this.resetTests();
            this.resetRuns();
            this.foundCache = null;
            this.projectNames.clear();
            this._projectPageCache = null;
            this.useChat(this.chat);
            if (this.settingsScreen?.view) this.settingsScreen.refreshInstructions().catch(() => {});
            this.post();
          })] : []),
      ...(typeof vscode.window.onDidStartTerminalShellExecution === "function"
        ? [vscode.window.onDidStartTerminalShellExecution((event) => this.captureTerminalStart(event))] : []),
      ...(typeof vscode.window.onDidEndTerminalShellExecution === "function"
        ? [vscode.window.onDidEndTerminalShellExecution((event) => { this.captureTerminalEnd(event).catch(() => {}); })] : []),
      ...(typeof vscode.window.onDidCloseTerminal === "function"
        ? [vscode.window.onDidCloseTerminal((term) => {
            let removed = false;
            for (const [exec, info] of this._liveServers.entries()) {
              if (info.terminal === term) { this._liveServers.delete(exec); removed = true; }
            }
            if (removed) { this._syncActiveServer(); this.post(); }
          })] : []),
      ...(typeof vscode.workspace.onDidSaveTextDocument === "function"
        ? [vscode.workspace.onDidSaveTextDocument((doc) => {
            if (doc?.uri?.scheme !== "file") return;
            this.preview.onFileChanged(doc.uri.fsPath, { bySolder: false }).catch(() => {});
            if (this.settingsScreen?.view) {
              if (this.settingsScreen._activeTab === "skills" && doc.uri.fsPath.toLowerCase().endsWith(".md")) this.settingsScreen.refreshSkills().catch(() => {});
              if (this.settingsScreen._activeTab === "rules") this.settingsScreen.refreshInstructions().catch(() => {});
            }
          })] : []),
      this.preview,
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration("solder")) return;
        if (["automaticMemory", "brainFolder", "brainRecall", "brainAutoReview", "brainEmbed", "endpoint", "embeddingModel", "meaningFloor", "readOnly"]
          .some((key) => event.affectsConfiguration("solder." + key))) {
          this.memoryChanged();
        }
        if (["nodeTestRunner", "readOnly", "model", "toolModels", "assistModels", "modelFilter", "scratchFolder"]
          .some(k => event.affectsConfiguration("solder." + k))) this.resetTests();
        // Commands need no setting of their own: a leftover solder.enableRun, at any scope, changes nothing.
        if (["readOnly", "model", "toolModels", "assistModels", "modelFilter", "scratchFolder"]
          .some(k => event.affectsConfiguration("solder." + k))) this.resetRuns();
        if (["endpoint", "model", "allowDelegate", "readOnly", "toolModels", "assistModels", "scratchFolder",
          "rules", "instructionFiles", "skillsFolders", "skillsOff", "docsFolders", "modelFilter"].some(k => event.affectsConfiguration(`solder.${k}`)))
          this.subagents.threads.clear();
        const connChanged = ["endpoint", "modelsEndpoint", "embeddingsEndpoint", "maxOutputTokens", "quietMs"]
          .some((k) => event.affectsConfiguration(`solder.${k}`));
        const modelsChanged = connChanged || ["modelFilter", "modelNames"].some((k) => event.affectsConfiguration(`solder.${k}`));
        if (modelsChanged || ["model", "toolModels", "assistModels", "scratchFolder"].some(k => event.affectsConfiguration(`solder.${k}`)))
          this.preview.visual?.revoke();
        if (connChanged) { this.resetClient(); this.cacheDiscount = this._loadCacheDiscount(); }
        if (modelsChanged) this.refreshModels();
        else if (["readOnly", "model", "effort", "toolModels", "assistModels", "promptCaching", "compactAtTokens", "autoPreview", "nodeTestRunner", "scratchFolder"].some((k) => event.affectsConfiguration(`solder.${k}`))) {
          this.settingsScreen.syncModels();
          this.post();
        }
        if (["docsFolders", "docsSearch", "embeddingModel", "embeddingsCache", "embedDailyBudget", "embedTokensPerMinute"]
          .some((k) => event.affectsConfiguration(`solder.${k}`))) this.tools.refreshDocs();
        if (event.affectsConfiguration("solder.scratchFolder")) this.useChat(this.chat);
        if (this.projectsView?.page && ["skillsFolders", "skillsOff", "instructionFiles"].some(k => event.affectsConfiguration("solder." + k))) this.post();
      }),
    );
    // The organisation's policy, read again every so often (Group Policy refreshes about every 90 minutes).
    const reread = setInterval(() => policy.refresh().then((changed) => { if (changed) this.policyChanged(); }, () => {}), POLICY_MS);
    context.subscriptions.push({ dispose: () => clearInterval(reread) });
    // Old backups are pruned to the storage limit a little after start, and after new ones.
    const prune = setTimeout(() => { try { this.tools.pruneBackups(); } catch { /* best effort */ } }, 30_000);
    context.subscriptions.push({ dispose: () => clearTimeout(prune) });
    // The docs index catches up in the background, a little after start (it's only read when searched).
    const timer = setTimeout(() => { this.tools.refreshDocs(); this.prunePastes(); pruneImages(this.imagesFolder()); }, 15_000);
    context.subscriptions.push({
      dispose: () => {
        clearTimeout(timer);
        this.brainService?.cancelReview();
        this.runs.stopAll();
        for (const child of this.childRuns.values()) { try { child.engine?.stop?.(); } catch { /* best effort */ } }
        this.childRuns.clear();
        this.subagents.threads.clear();
        this.resetTests();
        this.resetRuns();
        this._clearLiveTimer();
        if (this._stepPostQueued) { clearImmediate(this._stepPostQueued); this._stepPostQueued = null; }
        if (this._clipboard?.timer) { clearTimeout(this._clipboard.timer); this._clipboard = null; }
        this.settingsScreen.close();
        this.setup.dispose();
        this._projectPageCache = null;
        this.projectNames.clear();
        this._pageRead?.abort();
        this._projectReader?.dispose();
        this.tools.dispose();
      },
    });
    this.updateStatusBar();
  }

  /** @param {vscode.WebviewView} view */
  resolveWebviewView(view) {
    this.view = view;
    this._postedItems = null;
    this._lastEditorKey = "\0";
    this._resetPostedLive();
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    this._media = media;
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((message) => this.receiveMessage(view, message).catch((error) =>
      vscode.window.showErrorMessage(`Solder: ${error instanceof Error ? error.message : error}`)));
    view.onDidChangeVisibility(() => {
      if (this.view !== view) return;
      view.webview.postMessage({ type: "visible", visible: view.visible });
      if (view.visible) {
        this.syncChat();
        this._lastEditorKey = "\0";
        this.postEditor();
        this.post();
        this.replayDraftReplies();
        this.brainService?.scheduleIdleReview();
        if (this.runs.get(this.chat.id)?.live) this.postLive(true);
      }
    });
    if (typeof view.onDidDispose === "function") {
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = null;
          this._postedItems = null;
          this._lastEditorKey = "\0";
          this._resetPostedLive();
        }
      });
    }
    // Not set up yet (no gateway, or no key for one, as when your organization sets the gateway): the guided setup
    // starts by itself, once a window, rather than a connection error. It skips what your organization sets.
    this.refreshModels().then(async () => {
      if (this.modelsProblem !== "setup" || this.setupStarted || this.setup.view || this.settingsScreen.view) return;
      this.setupStarted = true;
      await this.setup.start();
    }).catch(() => {});
  }

  // ------------------------------------------------------------------ the host --

  get chat() { return this._chat; }
  set chat(next) {
    const old = this._chat;
    if (old && old.id !== next?.id) {
      const chips = this.drafts?.get(old.id);
      if (chips && !chips.length && !this.picking?.has(chips)) this.drafts.delete(old.id);
      // A final input event can be queued behind navigation.
      this._lastEmpty = !old.messages?.length && !this.store?.removed?.has(old.id) ? old : null;
      if (this._lastEmpty) this.trackDraft(old);
    }
    this._chat = next;
  }

  /** @param {string} id */
  hasDraft(id) {
    return this.composerDrafts?.has(id) || !!this.drafts?.get(id)?.length
      || [...this.draftReplies?.values() || []].some(reply => (reply.target || reply.chatId) === id);
  }

  /** Never recreate a deleted transcript or save an empty chat to make a menu entry. @param {any} chat */
  trackDraft(chat) {
    if (!chat?.id) return;
    if (!chat.messages.length && this.hasDraft(chat.id) && !this.store?.removed?.has(chat.id))
      (this.draftChats ??= new Map()).set(chat.id, chat);
    else this.draftChats?.delete(chat.id);
  }

  /** The banner error/pause/stop state for the currently displayed chat, or null. */
  get error() { return this.errors.get(this.chat?.id) ?? null; }
  set error(value) {
    const id = this.chat?.id;
    if (!id) return;
    if (value) this.errors.set(id, value);
    else this.errors.delete(id);
  }

  /** Whether `chatId` (defaulting to the displayed chat) currently has an active run. @param {string} [chatId] */
  isChatBusy(chatId = this.chat?.id) {
    if (this.runs.has(chatId) || this.editing?.has(chatId)) return true;
    const chat = this.chat?.id === chatId ? this.chat : this.store?.held?.(chatId);
    return !!chat?.batchOwner && this.store.batchAlive(chat.batchOwner);
  }

  /** Resolve a chat by id, preferring the open copy or any live running instance over a stale disk snapshot. @param {string} id */
  chatById(id) {
    if (!id) return null;
    if (this.chat?.id === id) return this.chat;
    return this.runs.get(id)?.chat || this.store.load(id) || this.draftChats?.get(id) || null;
  }

  /**
   * The newest chat in the list that isn't archived and opens, other than `skip`: what's shown at startup and after the
   * open chat goes. One whose file is damaged is listed but passed over. @param {string} [skip] @returns {any}
   */
  firstReadableChat(skip = "") {
    for (const listed of this.store.list()) {
      if (listed.archived || listed.id === skip) continue;
      const chat = this.chatById(listed.id);
      if (chat) return chat;
    }
    return null;
  }

  /** Whether a run for `chat` (or `overrideModel`) counts toward `MAX_CONCURRENT_RUNS` (Assist-lane runs do not). @param {any} chat @param {string} [overrideModel] */
  countsTowardCap(chat, overrideModel = "") {
    if (overrideModel) return laneOf(overrideModel, this.settings()) === "tool";
    return !this.onAssistModel(chat);
  }

  /** Clear the background-finished banner queue entry for `id`. @param {string} id */
  _removeAwayDone(id) {
    if (!id || !this.awayDone.length) return;
    this.awayDone = this.awayDone.filter((entry) => entry.id !== id);
  }

  /** Build a lightweight per-chat `WorkspaceTools` scope isolated from the panel viewer and sibling runs. @param {any} chat @param {Iterable<string>} [extraAttached] */
  toolsFor(chat, extraAttached = []) {
    const attached = this.attachedPaths(chat);
    for (const full of extraAttached) if (full) attached.add(String(full).toLowerCase());
    const folder = String(chat?.project || "");
    const projectSkills = folder && this.projects.has(folder) && !policy.locked("skillsFolders") ? skillsFolder(path.resolve(folder)) : "";
    return this.tools.forChat({
      folder: this.folderOf(chat),
      project: folder, home: chat.home,
      scratchDir: chat?.id ? this.tools.scratchPath(chat.id) : "",
      attached,
      projectSkills,
    });
  }

  /** Bind a run's requests to the client that started it. The gateway repeats
   * the checks after cooldown and backoff, including for whole replies.
   * @param {any} run @param {any} request */
  replyFor(run, request) {
    const client = this.client();
    if (run && client === this._client) run.route ??= client;
    const check = (skipLocation = false) => {
      const s = this.settings();
      if (request.signal?.aborted || (run?.route && run.route !== client)
        || (run?.recipient && (this.recipientModel(run.chat, s) !== run.recipient.model ||
          String(solderSettings().get("endpoint", "") || "") !== run.recipient.endpoint))
        || (!skipLocation && run?.tools?.location && !run.tools.location.current())
        || (s.modelAllowed && !s.modelAllowed(request.model)) || (s.modelLocked && request.model !== s.model)
        || laneOf(request.model, s) !== (request.assist ? "assist" : "tool")
        || (s.readOnly && request.tools?.some((/** @type {any} */ t) => t.function?.name === "write_file"))) {
        throw new Error(TEXTS.targetChanged);
      }
      request.beforeSend?.();
    };
    check(false);
    if (run?.visual) request = visualRequest(this, run, client, request);
    let inSyncDispatch = false;
    const guarded = { ...request, beforeSend: () => {
      const sync = inSyncDispatch;
      inSyncDispatch = false;
      if (this.client() !== client) throw new Error(TEXTS.targetChanged);
      check(sync);
    } };
    if (run?.note && !request.worker) return run.note.reply(client, guarded);
    inSyncDispatch = true;
    try { return client.reply(guarded); } finally { inSyncDispatch = false; }
  }

  /** Build an isolated `Engine` instance bound to `run`'s scoped host and event handler. @param {any} run */
  createEngine(run) {
    const panel = this;
    return new Engine({
      client: { reply: (/** @type {any} */ request) => this.replyFor(run, request) },
      host: this.host(run),
      // Token estimates and the request use the same settings snapshot.
      // Probe each offer once, on demand. Starting a command or test still
      // checks the live policy, workspace, approval and locked target.
      settings: () => {
        /** @type {boolean | undefined} */
        let tests;
        /** @type {boolean | undefined} */
        let commands;
        const base = this.settings(run?.tools);
        return Object.defineProperties(base, {
          interactive: { enumerable: true, configurable: true, value: run?.interactive !== false && !run?.note },
          testRunner: { enumerable: true, configurable: true, get() { return tests ??= !!panel.testsOffered(run); } },
          runOffered: { enumerable: true, configurable: true, get() { return commands ??= panel.commandsOffered(run, true); } },
          runEnabled: { enumerable: true, configurable: true, get() { return panel.commandsOffered(run); } },
        });
      },
      onEvent: (event) => this.onEvent(event, run),
      compactHolds: this.compactHolds,
    });
  }

  /**
   * Register a new per-chat run (Tool-lane runs capped at `MAX_CONCURRENT_RUNS`; Assist-lane runs uncapped).
   * Returns null if that chat is already running or the Tool-lane cap is reached.
   * @param {any} chat @param {{model?: string, counted?: boolean, interactive?: boolean, readOnly?: boolean, tools?: WorkspaceTools, extraAttached?: Iterable<string>}} [opts]
   */
  beginRun(chat, opts = {}) {
    if (!chat?.id || this.runs.has(chat.id) || this.editing?.has(chat.id)) return null;
    // Every run starts here: none for a chat deleted in this window or found deleted in another, whatever asked for it
    // after a wait (a queued message, Resume, a summary before a switch).
    if (this.store?.removed?.has(chat.id)) {
      if (opts.interactive !== false) vscode.window.showInformationMessage(`The chat "${chat.title || "Untitled"}" was deleted, so it can't run.`);
      return null;
    }
    if (chat.batchOwner && this.store.batchAlive(chat.batchOwner)) {
      vscode.window.showInformationMessage("Another window is still working on this batch.");
      return null;
    }
    const counted = opts.counted !== undefined ? !!opts.counted : this.countsTowardCap(chat, opts.model || "");
    const interactive = opts.interactive !== false;
    if (!this.runs.canStart(chat.id, counted)) {
      if (interactive) {
        vscode.window.showInformationMessage(`Up to ${this.runs.maxRuns} Tool-lane chats can run at once (Assist chats don't count toward this limit). Wait for one to finish or press Stop first.`);
      }
      return null;
    }
    this.brainService?.cancelReview();
    const tools = opts.tools || this.toolsFor(chat, opts.extraAttached);
    const run = this.runs.add({
      id: chat.id,
      chat,
      engine: null,
      tools,
      interactive,
      readOnly: !!opts.readOnly,
      counted,
    });
    if (counted && this.runs.countedSize() > 1) this.cacheDiscount?.resetStretch();
    run.engine = this.createEngine(run);
    this._removeAwayDone(chat.id);
    this.unreadChats.delete(chat.id);
    return run;
  }

  /** Run `fn(run)` to completion and always release `run`'s slot in `this.runs`. @template T @param {any} run @param {(run: any) => Promise<T>} fn */
  async executeRun(run, fn) {
    try {
      return await fn(run);
    } finally {
      run.visual?.finish();
      if (run.chat?.messages.length) this.draftChats?.delete(run.id);
      this.runs.delete(run.id, run);
      if (this.chat?.id === run.id) this._clearLiveTimer();
      this.post();
      this.brainService?.onRunFinished?.();
    }
  }

  /** Find the active run targeted by a webview IPC message (honoring `message.chatId` when supplied). @param {any} message */
  targetRun(message) {
    const id = typeof message?.chatId === "string" && message.chatId ? message.chatId : this.chat?.id;
    return this.runs.get(id) ?? null;
  }

  /** Use the initiating run's workspace even if a different chat is now open.
   * @param {any} run @param {any} parent @param {any} tools @param {string} [callId] @param {boolean} [display] */
  workerContext(run, parent, tools, callId = "", display = false) {
    if (!run || run.note || run.visual || !tools?.workerVersion || !this.subagents?.threads
      || !allowsWorkerHistory(parent, this.settings(), display)) return;
    const metaCheck = () => {
      const s = this.settings();
      const model = s.modelLocked ? s.model : parent.model || s.model;
      const location = tools.location;
      if (!location || !this._client || (run.route && run.route !== this._client)
        || !allowsWorkerHistory(parent, s, display) || !model || (s.modelAllowed && !s.modelAllowed(model))
        || laneOf(model, s) !== "tool" || run.note || run.visual) return null;
      return { model, location };
    };
    const hashBind = (/** @type {string} */ model, /** @type {any} */ location, /** @type {any} */ context) => {
      if (!workerRoutes.has(this._client)) workerRoutes.set(this._client, crypto.randomUUID());
      return crypto.createHash("sha256").update(JSON.stringify([
        parent.id, model, workerRoutes.get(this._client), solderSettings().get("endpoint", ""),
        location.binding, location.base, location.project, location.home, tools.scratchDir, context,
      ])).digest("hex");
    };
    return { parent, tools, callId,
      bind: () => {
        const meta = metaCheck();
        const homes = new Map();
        if (!meta || !meta.location.current(homes)) return "";
        const context = this.promptContext({ ...parent, agentsSeen: [...(parent.agentsSeen || [])] }, false, { location: meta.location, homes });
        return hashBind(meta.model, meta.location, context);
      },
      bindAsync: async (/** @type {any} */ step) => {
        const meta = metaCheck();
        if (!meta) return "";
        if (step && step.parent === parent && step.tools === tools && step.location === meta.location && step.context
          && step.context.readOnly === readOnly() && JSON.stringify(this.tools.roots()) === JSON.stringify(meta.location.roots)) {
          return hashBind(meta.model, meta.location, step.context);
        }
        const homes = new Map();
        const ok = meta.location.currentAsync ? await meta.location.currentAsync(homes, step?.signal) : meta.location.current(homes);
        if (!ok) return "";
        const context = this.promptContext !== SolderPanel.prototype.promptContext
          ? this.promptContext({ ...parent, agentsSeen: [...(parent.agentsSeen || [])] }, false, { location: meta.location, homes })
          : await this.promptContextAsync({ ...parent, agentsSeen: [...(parent.agentsSeen || [])] }, false, { location: meta.location, homes }, step);
        if (step) { step.parent = parent; step.tools = tools; step.location = meta.location; step.homes = homes; step.context = context; }
        return hashBind(meta.model, meta.location, context);
      },
    };
  }

  /** Execute a `delegate` tool call as an isolated non-interactive subagent (read Assist-first, edit scoped Tool-lane). */
  async runSubagentFor(/** @type {any} */ run, /** @type {any} */ args, /** @type {any} */ ctx) {
    const parentChat = ctx?.chat || run?.chat || this.chat;
    const settings = this.settings();
    const currentModel = String((settings.modelLocked ? settings.model : parentChat.model || settings.model) || "");
    const assistModel = settings.modelLocked ? "" : (this.laneTarget(currentModel, "assist", settings) || "");
    const toolModel = currentModel && laneOf(currentModel, settings) === "tool"
      ? currentModel
      : (settings.modelLocked ? currentModel : (this.laneTarget(currentModel, "tool", settings) || currentModel));
    let turnReadOnly = false;
    for (let i = (parentChat.messages?.length || 0) - 1; i >= 0; i--) {
      const m = parentChat.messages[i];
      if (m.role === "user" && !m.meta?.resume) { turnReadOnly = !!m.meta?.readOnlyTurn; break; }
    }
    const callId = ctx?.callId || "";
    if (run && callId) run.subagents ??= new Map();
    let lastPosted = 0;
    /** @type {any} */
    let progressTimer = null;
    const flushProgress = () => {
      progressTimer = null;
      lastPosted = Date.now();
      if (this.chat?.id === run?.id) { this._itemsGen++; this.post(); }
    };
    const baseTools = run?.tools ? run.tools.forChat(run.tools) : this.toolsFor(parentChat);
    let result;
    try {
      result = await runSubagent({
        args,
        parentChat,
        context: this.workerContext(run, parentChat, baseTools, callId),
        exactScope: ctx.exactScope,
        mayStart: ctx.mayStart,
        eligible: (model, lane) => {
          const s = this.settings();
          return allowsDelegation(parentChat, s) && (!run?.route || run.route === this._client)
            && (!ctx.exactScope || (model === ctx.exactScope.model && model === (s.modelLocked ? s.model : parentChat.model || s.model)))
            && (!s.modelAllowed || s.modelAllowed(model))
            && (!s.modelLocked || model === s.model) && laneOf(model, s) === lane;
        },
        parentSignal: ctx?.signal,
        baseTools,
        pathLock: this.pathLock,
        onChange: ctx.onChange, readOnlyNow: () => readOnly() || !!this.settings().readOnly,
        pool: this.subagents,
        readOnly: readOnly(),
        turnReadOnly,
        assistModel,
        toolModel,
        newChat: () => Engine.newChat(),
        createEngine: ({ lane, mode, shownScope, subTools, maxRounds, onEvent, checkAdmission }) => new Engine({
          client: { reply: (/** @type {any} */ request) => this.replyFor(run, { ...request, worker: true, beforeSend: () => {
            if (!checkAdmission() || request.model !== (lane === "tool" ? toolModel : assistModel)
              || !!request.assist !== (lane === "assist")) throw new Error(TEXTS.targetChanged);
          } }) },
          host: {
            systemPrompt: async (/** @type {any} */ c, /** @type {any} */ step = undefined) => systemPrompt({
              ...(this.promptContext !== SolderPanel.prototype.promptContext ? this.promptContext(c) : await this.promptContextAsync(c, false, undefined, step)),
              readOnly: mode === "read" || readOnly(),
              allowDelegate: false,
              subagentPrompt: mode === "edit" ? SUBAGENT.editSystem(shownScope) : SUBAGENT.readSystem,
            }),
            assistContext: async (/** @type {any} */ c, /** @type {AbortSignal|undefined} */ signal = undefined) => ({
              ...(this.promptContext !== SolderPanel.prototype.promptContext ? this.promptContext(c) : await this.promptContextAsync(c, false, undefined, { signal })),
              readOnly: true, scratchFolder: "",
            }),
            runTool: (/** @type {string} */ n, /** @type {any} */ a, /** @type {any} */ c) => subTools.run(n, a, c),
            settleEdits: (/** @type {string} */ group) => subTools.settleEdits(group),
            commitRules: (/** @type {any} */ c, /** @type {any} */ result, /** @type {{delivered?: boolean, staleRuleKeys?: Set<string>} | undefined} */ options = undefined) => {
              subTools.commitPendingRules?.(c, result, options);
            },
            needsApproval: () => null,
            save: async () => {},
            imageUrl: () => "",
          },
          settings: () => ({
            ...this.settings(baseTools),
            readOnly: mode === "read" || readOnly(),
            allowDelegate: false,
            isSubagent: true,
            maxRounds,
            assistMaxRounds: maxRounds,
          }),
          onEvent: (event) => {
            this.log.event({ ...event, subagent: true, parent: parentChat.id, lane });
            if (event.type === "usage" && event.credits) {
              this.credits = event.credits;
              this.updateStatusBar();
            }
            onEvent(event);
          },
        }),
        onRegister: (entry) => {
          this.childRuns.set(entry.id, { ...entry, location: baseTools.location, tools: baseTools });
          if (entry.counted) {
            this.cacheDiscount?.resetStretch();
            for (const active of this.runs.values()) if (active.counted) active.billedOverlap = true;
          }
          return () => { this.childRuns.delete(entry.id); };
        },
        onProgress: ({ role, mode, lane, steps, detail, since }) => {
          if (!run || !callId) return;
          const tag = mode === "edit" ? "[edit] " : "";
          const laneHint = " · " + lane + " · " + (lane === "assist" ? assistModel : toolModel);
          const stepHint = steps > 0 ? " · " + steps + (steps === 1 ? " call" : " calls") : "";
          const tail = detail ? ` · ${detail.length > 52 ? detail.slice(0, 51) + "…" : detail}` : "";
          const action = args?.resume ? "resume" : "delegate";
          run.subagents.set(callId, { label: `${action} ${tag}${role}${laneHint}${stepHint}${tail}`, since });
          const wait = 150 - (Date.now() - lastPosted);
          if (wait <= 0) { if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; } flushProgress(); }
          else if (!progressTimer) { progressTimer = setTimeout(flushProgress, wait); progressTimer.unref?.(); }
        },
        onFileChanged: (fullPath, shown) => {
          this.preview.onFileChanged(fullPath, {
            bySolder: true,
            shown,
            roots: this.previewRootsFor(fullPath, parentChat.id),
            autoOpen: false,
          }).catch(() => {});
        },
      });
      return result;
    } finally {
      if (progressTimer) clearTimeout(progressTimer);
      if (run?.subagents && callId) {
        // Wire order may leave this completed sibling waiting behind an earlier call.
        run.subagents.set(callId, { done: true, label: result?.summary || "Subagent interrupted",
          failed: result?.failed ?? true, output: result?.output });
        flushProgress();
      }
      if (this.chat?.id === parentChat.id) this.updateStatusBar();
    }
  }

  resetTests() {
    this.testPermissions?.forget();
    this.testEpoch = (this.testEpoch || 0) + 1;
    for (const active of this.runs?.values?.() || []) active.engine?.withdrawExecution?.("run_tests");
    this.runningTest?.abort();
  }

  /** Only the machine's explicit choice. Do not use a workspace value, PATH lookup or terminal.
   * @param {any} run */
  testRuntime(run) {
    if (!run?.interactive || run.readOnly || run.note || run.visual || run.testsMoved || this.runs.get(run.id) !== run) return "";
    return this.testProgram(run.tools);
  }

  /** Whether this run's requests offer run_tests: as testRuntime, but the same for every turn of the chat, so a /plan or
   * review, a note or an inspection leaves the cached prefix as it was. The engine refuses a call on such a turn, and
   * testRuntime still decides whether tests may be planned. @param {any} run */
  testsOffered(run) {
    if (!run?.interactive || run.testsMoved || this.runs.get(run.id) !== run) return "";
    return this.testProgram(run.tools, true);
  }

  /** @param {any} tools @param {boolean} [request] */
  testProgram(tools, request = false) {
    try {
      if (!this.testPermissions || !vscode.workspace.isTrusted || vscode.env?.remoteName || policy.error || readOnly()) return "";
      const settings = solderSettings();
      if (policy.problems.some(p => /^(AllowTestRuns|ReadOnly):/.test(p))
        || (policy.locked("allowTestRuns") && settings.get("allowTestRuns", 0) !== 1)) return "";
      const program = settings.inspect("nodeTestRunner")?.globalValue;
      const location = tools?.location;
      if (!program || (request ? !location?.binding || JSON.stringify(this.tools.roots()) !== JSON.stringify(location.roots)
        : !location?.current())) return "";
      const roots = tools.roots();
      if (roots.length !== (vscode.workspace.workspaceFolders || []).length) return "";
      return trustedRuntime(program, [...roots, tools.scratchRoot()]) ? program : "";
    } catch { return ""; }
  }

  /** Bind a test approval to this chat, connection, directory, runtime and exact test inputs.
   * @param {any} run @param {any} chat @param {any} args */
  prepareTests(run, chat, args) {
    const describe = (/** @type {boolean} */ planning = false) => {
      const program = this.testRuntime(run);
      if (!program || chat !== run.chat || chat.id !== run.id || !run.route || run.route !== this._client) return null;
      const tools = run.tools;
      const cwd = args.scratch ? tools.scratchDir : tools.base();
      const scratch = tools.scratchRoot();
      if (args.scratch ? (!scratch || cwd !== tools.scratchPath(chat.id) || path.dirname(cwd) !== scratch)
        : (!cwd || !tools.rootOf(cwd))) return null;
      const s = this.settings(), model = this.recipientModel(chat, s);
      if (!model || s.readOnly || (s.modelAllowed && !s.modelAllowed(model)) || laneOf(model, s) !== "tool") return null;
      if (!workerRoutes.has(run.route)) workerRoutes.set(run.route, crypto.randomUUID());
      const binding = JSON.stringify([this.testEpoch, run.id, model, workerRoutes.get(run.route), tools.location.binding, chat.project || ""]);
      const dirty = (/** @type {string} */ file) => vscode.workspace.textDocuments.some(d =>
        d.isDirty && d.uri.scheme === "file" && !path.relative(d.uri.fsPath, file));
      const problem = planning ? () => this.warnTestFolder(cwd) : undefined;
      return testPlan({ program, cwd, folders: [...tools.roots(), scratch], binding, dirty, problem }, args);
    };
    const plan = describe(true);
    if (!plan) return null;
    // Background work must wait for a card in its own chat, even with a prior exception.
    const allowed = this.testPermissions.allows(run.id, plan) && this.chat?.id === run.id;
    if (!allowed) this.testPermissions.revoke(run.id, plan);
    return { command: plan.command, cwd: plan.cwd, allowed,
      execute: (/** @type {boolean} */ remember, /** @type {AbortSignal} */ signal, /** @type {()=>boolean} */ current) =>
        // By the name the working folder was given and by the real path the tests run in.
        this.pathLock.withPaths([...new Set([plan.cwd, plan.folder])], async () => {
          await this.store.saving.get(run.id);
          if (!current() || this.chat?.id !== run.id || this.runningTest || !this.store.atKnownRevision(run.id)
            || describe()?.stamp !== plan.stamp || (allowed && !this.testPermissions.allows(run.id, plan))) {
            return { failed: true, summary: "Tests not run", output: TESTS.changed };
          }
          const stop = new AbortController();
          this.runningTest = stop;
          if (remember) this.testPermissions.remember(run.id, plan);
          try {
            const result = await executeTests(plan, AbortSignal.any([signal, stop.signal]));
            if (result.issue) this.testPermissions.revoke(run.id, plan);
            return TESTS.report(result);
          } finally { this.runningTest = undefined; }
        }, signal),
    };
  }

  /** Say why the Node.js test runner refused a working folder that leads elsewhere, once a window for each folder. The
   * model is told only that the tests didn't run. @param {string} cwd */
  warnTestFolder(cwd) {
    const key = cwd.toLowerCase(), real = realPath(cwd);
    if ((this.testFolderWarned ??= new Set()).has(key)) return;
    this.testFolderWarned.add(key);
    void vscode.window.showWarningMessage(`Tests didn't run. The Node.js test runner runs tests only in a folder opened by its `
      + `real path, and ${cwd} leads to ${real} through a link, a junction or another drive. Open ${real} as the workspace `
      + "folder to run tests there.");
  }

  /** Revoke every remembered command and stop any command still running, in every chat. */
  resetRuns() {
    this.runPermissions?.forget();
    this.runEpoch = (this.runEpoch || 0) + 1;
    for (const active of this.runs?.values?.() || []) active.engine?.withdrawExecution?.("run");
    for (const stop of this.runningCommands?.values() || []) stop.abort();
  }

  /** Forget a chat's remembered tests and commands together: whatever changed its folder, model or history covers both.
   * @param {string} id */
  forgetGrants(id) {
    this.testPermissions?.forget(id);
    this.forgetCommandGrants(id);
    this.brainService?.clearChat?.(id);
  }

  /** Forget also covers repeat consent waiting for a folder. A single explicit run keeps its approval.
   * @param {string} id */
  forgetCommandGrants(id) {
    this.runPermissions?.forget(id);
    const active = this.runs?.get?.(id);
    if (active) active.commandGrantVersion = (active.commandGrantVersion || 0) + 1;
  }

  /**
   * Whether this run may be offered `run`: only the interactive, writable Tool parent that may also run tests, never a
   * worker, note, visual, read-only task or a run whose chat moved folder, and only while it is still that chat's run.
   * @param {any} run @returns {boolean}
   */
  commandsAllowed(run) {
    if (!run?.interactive || run.readOnly || run.note || run.visual || run.testsMoved || this.runs.get(run.id) !== run) return false;
    return this.commandsEnabled(run.tools);
  }

  /** Whether this run's requests offer `run`: as commandsAllowed, but the same for every turn of the chat (see
   * testsOffered). commandsAllowed still decides whether a command may be planned.
   * @param {any} run @param {boolean} [request] @returns {boolean} */
  commandsOffered(run, request = false) {
    if (!run?.interactive || run.testsMoved || this.runs.get(run.id) !== run) return false;
    return this.commandsEnabled(run.tools, request);
  }

  /**
   * Needs no setting of the user's. Only a trusted, local, writable window whose workspace folders all are still the
   * ones `tools` was made for, under the organisation's AllowRun and AllowTestRuns policies (absent or 1 leaves it on;
   * any other value, one that won't read, or a policy that can't be read turns it off). The retired
   * `solder.enableRun` is neither read nor written, at any scope. Being offered is not being allowed: each command
   * still needs its card, or this chat's remembered exact repeat.
   * @param {any} tools @param {boolean} [request] @returns {boolean}
   */
  commandsEnabled(tools, request = false) {
    try {
      if (!this.runPermissions || !vscode.workspace.isTrusted || vscode.env?.remoteName || policy.error || readOnly()) return false;
      const settings = solderSettings();
      if (policy.problems.some(p => /^(AllowRun|AllowTestRuns|ReadOnly):/.test(p))
        || ["allowRun", "allowTestRuns"].some(name => policy.locked(name) && settings.get(name, 0) !== 1)) return false;
      // A request estimate and its schema don't need their own disk probes.
      // replyFor checks the full binding before handing off and again on
      // every send. Planning, execution and diagnostics still check here.
      const location = tools?.location;
      if (request ? !location?.binding || JSON.stringify(this.tools.roots()) !== JSON.stringify(location.roots)
        : !location?.current()) return false;
      const roots = tools.roots();
      return roots.length > 0 && roots.length === (vscode.workspace.workspaceFolders || []).length;
    } catch { return false; }
  }

  /**
   * Plan one workspace command for approval and execution.
   * Every command can be remembered per chat by normalized `(command, resolved cwd)`.
   * @param {any} run @param {any} chat @param {any} args @param {(code:string, detail?:string)=>void} [reportProblem]
   * @returns {{command:string, cwd:string, explanation?:string, allowed:boolean, repeatable:boolean,
   *   execute(remember:boolean, signal:AbortSignal, current:()=>boolean, delivery?:{approved:boolean, started:()=>void}):Promise<any>} | null}
   */
  prepareCommand(run, chat, args, reportProblem) {
    const tools = run?.tools;
    const resolveRoot = () => {
      const cwd = typeof args?.cwd === "string" ? args.cwd.trim() : "";
      // Only an absolute path can opt out of the main root. Select from
      // this turn's original roots, without probing an unrecognized path.
      const pinned = tools?.location?.folder ?? tools?.folder;
      const selected = !pinned && path.isAbsolute(cwd) ? tools?.rootOf(cwd) : "";
      const rawRoot = selected || tools?.base();
      const workspaceRoot = rawRoot ? tools.rootOf(rawRoot) : "";
      if (!rawRoot || !workspaceRoot) return null;
      const root = path.isAbsolute(rawRoot) ? path.resolve(rawRoot) : path.resolve(workspaceRoot, rawRoot);
      if (!tools.rootOf(root) || (tools.scratchDir && within(root, tools.scratchDir))) return null;
      return { root, workspaceRoot: path.resolve(workspaceRoot) };
    };
    /** @returns {any} */
    const describe = () => {
      if (!this.commandsAllowed(run) || chat !== run.chat || chat.id !== run.id || !run.route || run.route !== this._client) return null;
      const roots = resolveRoot();
      if (!roots) return null;
      const { root, workspaceRoot } = roots;
      const s = this.settings(), model = this.recipientModel(chat, s);
      if (!model || s.readOnly || (s.modelAllowed && !s.modelAllowed(model)) || laneOf(model, s) !== "tool") return null;
      if (!workerRoutes.has(run.route)) workerRoutes.set(run.route, crypto.randomUUID());
      const binding = JSON.stringify([this.runEpoch, run.id, model, workerRoutes.get(run.route), tools.location.binding, chat.project || ""]);
      const plan = commandRunner.commandPlan({ cwd: root, workspaceRoot, binding }, args, reportProblem);
      return plan && typeof plan.cwd === "string" && within(plan.realCwd || realPath(plan.cwd), plan.realRoot || realPath(root)) && typeof plan.command === "string"
        && typeof plan.key === "string" && typeof plan.stamp === "string" ? { plan, root } : null;
    };
    const first = describe();
    if (!first) return null;
    const { plan, root } = first;
    const allowed = this.runPermissions.allows(run.id, plan) && this.chat?.id === run.id;
    const notRun = () => ({ failed: true, summary: "Command not run", output: RUN.changed });
    const expectedRoot = plan.realRoot || realPath(root);
    const expectedCwd = plan.realCwd || realPath(plan.cwd);
    // An internal junction may have a different launch path. Show the
    // exact folder PowerShell receives and keep all spellings locked.
    const held = [...new Set([plan.cwd, plan.launchCwd, expectedCwd])];
    return { command: plan.command, cwd: plan.launchCwd, ...(plan.explanation ? { explanation: plan.explanation } : {}), allowed, repeatable: true,
      execute: (remember, signal, current, delivery) => {
        const confirmed = !allowed && delivery?.approved === true && this.chat?.id === run.id;
        const grantVersion = run.commandGrantVersion;
        let started = false;
        return this.pathLock.withPaths(held, async () => {
          await this.store.saving.get(run.id);
          if (signal.aborted || !current() || (!confirmed && this.chat?.id !== run.id) || this.runningCommands.has(run.id)
            || !this.commandsAllowed(run) || (allowed && !this.runPermissions.allows(run.id, plan))) {
            return notRun();
          }
          // Re-resolve cwd under the folder lock so a swapped junction cannot redirect launch outside or elsewhere.
          const live = resolveRoot();
          const rechecked = live
            ? commandRunner.resolveWorkspaceCwd(live.root, typeof args.cwd === "string" ? args.cwd : "", { workspaceRoot: live.workspaceRoot })
            : null;
          if (!rechecked || path.relative(rechecked.cwd, plan.cwd) || path.relative(rechecked.launchCwd, plan.launchCwd)
            || !sameTargetPath(rechecked.realRoot, expectedRoot, live.root)
            || !sameTargetPath(rechecked.realCwd, expectedCwd, plan.cwd)) {
            return notRun();
          }
          const stop = new AbortController();
          this.runningCommands.set(run.id, stop);
          if (remember && grantVersion === run.commandGrantVersion) this.runPermissions.remember(run.id, plan);
          try {
            delivery?.started();
            started = true;
            const result = await commandRunner.executeCommand({ ...plan, cwd: rechecked.launchCwd || rechecked.realCwd }, AbortSignal.any([signal, stop.signal]));
            return RUN.report(result);
          } finally {
            if (this.runningCommands.get(run.id) === stop) this.runningCommands.delete(run.id);
          }
        }, signal).catch((/** @type {unknown} */ error) => {
          if (started) throw error;
          return notRun();
        });
      },
    };
  }

  host(/** @type {any} */ run = null) {
    const tools = run?.tools || this.tools;
    /** @type {{homes:Map<string,string>, plain:Set<string>, current:boolean, files:Map<any,any>, promises:Map<any, Promise<any>>, plainInside:Map<any, {full:string, leafSize?:number}>, approvalPromises:Map<any, Promise<string|null>>, lexInside:Set<any>, rules:Map<string, Promise<boolean>>}|undefined} */
    let reads;
    /** Single-dispatch resolved-path cache from needsApproval -> synchronous lockPaths/approvalStamp only (never reused across async waits). @type {WeakMap<object, {name:string, file:any}>} */
    const dispatchResolved = new WeakMap();
    /** Per-call resolved file metadata for `readUpperBound` across the lifetime of an async `_batch`. @type {WeakMap<object, {full:string, leafSize?:number}>} */
    const readMeta = new WeakMap();
    /** Per-call batch preflight state so async per-call approval/read continues after synchronous `launch(start)` returns. @type {WeakMap<object, any>} */
    const argReads = new WeakMap();
    return {
      // Resolve pinned folders asynchronously, then launch candidate read_file resolutions concurrently without
      // a leaf lstat/realpath group barrier: only lexically outside candidates block preflight, while workspace
      // candidates settle their own lstat/realpath independently so fast siblings complete immediately.
      prepareReads: async (/** @type {any[]} */ candidates = [], /** @type {AbortSignal|undefined} */ signal = undefined) => {
        const homes = new Map();
        const asyncWalks = new Map();
        const current = !tools.location || await tools.location.currentAsync(homes, signal);
        /** @type {Map<any, any>} */
        const files = new Map();
        /** @type {Map<any, Promise<any>>} */
        const promises = new Map();
        /** @type {Map<any, {full:string, leafSize?:number}>} */
        const plainInside = new Map();
        /** @type {Map<any, Promise<string | null>>} */
        const approvalPromises = new Map();
        /** @type {Set<any>} */
        const lexInside = new Set();
        const roots = tools.roots ? tools.roots() : [];
        const base = tools.base ? (tools.base() || process.cwd()) : process.cwd();
        const batchReads = { homes, plain: new Set(), current, files, promises, plainInside, approvalPromises, lexInside, rules: new Map() };
        if (current && Array.isArray(candidates) && candidates.length && tools.resolveAsync) {
          for (const args of candidates) {
            if (!args || typeof args !== "object" || !args.path) continue;
            argReads.set(args, batchReads);
            const raw = String(args.path ?? "").trim().replace(/^["']|["']$/g, "");
            if (raw && !/^solder:(?:help|docs|reference)$/i.test(raw)) {
              const full = path.resolve(base, raw);
              const fullLow = full.toLowerCase();
              if (!/^\\\\/.test(full) && roots.some((/** @type {string} */ r) => {
                const rl = path.resolve(r).toLowerCase();
                return fullLow === rl || fullLow.startsWith(rl.endsWith(path.sep) ? rl : rl + path.sep);
              })) {
                lexInside.add(args);
              }
            }
            /** @type {(reason: string | null) => void} */
            let resolveApproval = () => {};
            let settledApproval = false;
            const finishApproval = (/** @type {string | null} */ reason) => {
              if (settledApproval) return;
              settledApproval = true;
              resolveApproval(reason);
            };
            const approvalP = new Promise((resolve) => { resolveApproval = resolve; });
            approvalPromises.set(args, approvalP);
            const p = tools.resolveAsync(args.path, homes, asyncWalks, signal, (/** @type {{full:string, leafSize?:number}} */ info) => {
              plainInside.set(args, info);
              readMeta.set(args, info);
              finishApproval(null);
            }).then((/** @type {any} */ file) => {
              files.set(args, file);
              if (file) readMeta.set(args, file);
              finishApproval(file ? tools.needsApproval("read_file", args, false, file) : null);
              return file;
            }, () => {
              finishApproval(null);
              return undefined;
            });
            promises.set(args, p);
          }
          const outsideChecks = candidates
            .filter((args) => args && typeof args === "object" && args.path && !lexInside.has(args))
            .map((args) => approvalPromises.get(args));
          if (outsideChecks.length) await Promise.all(outsideChecks);
        }
        return (/** @type {() => Promise<any>} */ start) => {
          reads = batchReads;
          try { return start(); } finally { reads = undefined; }
        };
      },
      readUpperBound: (/** @type {string} */ name, /** @type {any} */ args, /** @type {number} */ maxStepChars) => {
        if (name !== "read_file" || !args || typeof args !== "object" || !tools.readUpperBound) return undefined;
        const file = readMeta.get(args)
          || (dispatchResolved.get(args)?.name === "read_file" ? dispatchResolved.get(args).file : undefined);
        return tools.readUpperBound(file, args, maxStepChars);
      },
      commitRules: (/** @type {any} */ chat, /** @type {any} */ result, /** @type {{delivered?: boolean, staleRuleKeys?: Set<string>} | undefined} */ options = undefined) => {
        tools.commitPendingRules?.(chat, result, options);
      },
      brain: this.brainService?.engineAdapter(),
      systemPrompt: async (/** @type {any} */ chat, /** @type {any} */ step = undefined) => systemPrompt(
        this.promptContext !== SolderPanel.prototype.promptContext
          ? this.promptContext(chat)
          : await this.promptContextAsync(chat, false, undefined, step)
      ),
      prepareTests: (/** @type {any} */ chat, /** @type {any} */ args) => this.prepareTests(run, chat, args),
      prepareCommand: (/** @type {any} */ chat, /** @type {any} */ args, /** @type {((code:string, detail?:string)=>void) | undefined} */ reportProblem) =>
        this.prepareCommand(run, chat, args, reportProblem),
      forgetWorkerViews: (/** @type {any} */ chat) => this.subagents?.threads?.forgetViews(chat.id),
      workerRoster: (/** @type {any} */ chat, /** @type {boolean} */ onlyReads, /** @type {Map<number,string>|undefined} */ prior,
        /** @type {{valid?:()=>boolean, replayOnly?:boolean}} */ view = {}) => {
        const ctx = this.workerContext(run, chat, tools, "", true);
        if (!ctx) return "";
        const s = this.settings();
        const assist = !s.modelLocked && !!this.laneTarget(chat.model || s.model, "assist", s);
        view.replayOnly = !allowsWorkerHistory(chat, s);
        return this.subagents.threads.roster(ctx, onlyReads, assist, prior, view);
      },
      workerRosterAsync: async (/** @type {any} */ chat, /** @type {boolean} */ onlyReads, /** @type {Map<number,string>|undefined} */ prior,
        /** @type {{valid?:(step?:any)=>boolean|Promise<boolean>, replayOnly?:boolean}} */ view = {}, /** @type {any} */ step = undefined) => {
        const ctx = this.workerContext(run, chat, tools, "", true);
        if (!ctx) return "";
        const s = this.settings();
        const assist = !s.modelLocked && !!this.laneTarget(chat.model || s.model, "assist", s);
        view.replayOnly = !allowsWorkerHistory(chat, s);
        return this.subagents.threads.rosterAsync(ctx, onlyReads, assist, prior, view, step);
      },
      canResumeWorker: (/** @type {any} */ chat, /** @type {any} */ args, /** @type {string[]} */ evidence = []) => {
        const ctx = this.workerContext(run, chat, tools);
        if (!ctx || typeof args.resume !== "string" || !args.resume) return false;
        if (args.mode === "edit") {
          const scope = resolveSubagentScope(args.paths, tools);
          const worker = scope.ok && this.subagents.threads.match(ctx, args.resume, scope);
          if (!worker) return false;
          for (const file of worker.files.values()) evidence.push(file.full);
          return true;
        }
        const s = this.settings();
        return (s.modelLocked || !this.laneTarget(chat.model || s.model, "assist", s))
          && !!this.subagents.threads.match(ctx, args.resume, null);
      },
      isRemoved: (/** @type {string} */ id) => this.store.removed.has(id),
      updateTitle: async (/** @type {string} */ id, /** @type {(chat: any, current: () => boolean) => Promise<void>} */ apply) => {
        let active = this.runs.get(id);
        while (active) {
          const wait = active.visual ? active.completion : null;
          if (!wait) break;
          await wait;
          active = this.runs.get(id);
        }
        const target = this.chatById(id);
        if (!target) return;
        await apply(target, () => this.store.held(id) === target);
      },
      reviewSystem: async (/** @type {any} */ chat, /** @type {AbortSignal|undefined} */ signal = undefined) => {
        const { workspace, folders, instructions, rules } = this.promptContext !== SolderPanel.prototype.promptContext
          ? this.promptContext(chat, true)
          : await this.promptContextAsync(chat, true, undefined, { signal });
        return systemPrompt({ workspace, folders, instructions, rules, readOnly: true, allowDelegate: false });
      },
      editScope: (/** @type {string[]} */ paths) => {
        const scope = resolveSubagentScope(paths, tools);
        if (!scope.ok) return null;
        // A coordination plan enumerates files. Do not count folders as files
        // or admit a broad directory grant disguised as one target.
        return scope.logical.every(p => tools.singleFile(p)) ? scope : null;
      },
      // The same facts, for an Assist model's introduction (which says them in its own words).
      assistContext: async (/** @type {any} */ chat, /** @type {AbortSignal|undefined} */ signal = undefined) => this.promptContext !== SolderPanel.prototype.promptContext
        ? this.promptContext(chat)
        : await this.promptContextAsync(chat, false, undefined, { signal }),
      // File identity for comparing dependencies only. Permission to edit is
      // checked separately, even when a worker cannot be assigned this path.
      changePaths: (/** @type {string[]} */ paths) => paths.flatMap(raw => {
        const { full } = tools.resolve(raw);
        return [full, tools.canonical(full)];
      }),
      resolveScope: (/** @type {string[]} */ paths) => {
        const scope = resolveSubagentScope(paths, tools);
        return scope.ok ? scope.normalized : { error: scope.error };
      },
      approvalStamp: (/** @type {string} */ name, /** @type {any} */ args) => tools.approvalStamp(name, args),
      runTool: async (/** @type {string} */ name, /** @type {any} */ args, /** @type {any} */ ctx) => {
        // These calls never acquire a path lock. Check the pinned folders once,
        // immediately at admission, and use those roots for this resolution only.
        const lookup = name === "read_file" || name === "find_files";
        if (name === "delegate") {
          if (tools.location && !tools.location.current()) return { failed: true, output: TEXTS.targetChanged, summary: "Workspace changed" };
          return await this.runSubagentFor(run, args, ctx);
        }
        const preEntry = !ctx.waitedApproval && !ctx.reason && args && typeof args === "object" ? dispatchResolved.get(args) : undefined;
        if (args && typeof args === "object") dispatchResolved.delete(args);
        if (ctx.waitedApproval) {
          tools._invalidateNegRules?.();
          tools._invalidatePathCaches?.();
        }
        // Reuse preResolved only within this synchronous pre-lock admission (lockPaths / approvalStamp).
        const preResolved = preEntry && preEntry.name === name ? preEntry.file : undefined;
        const locks = tools.lockPaths(name, args, preResolved);
        const needsStamp = ctx.stamp !== undefined || !!ctx.reason || name === "move_item" || name === "remove_item";
        const stamp = ctx.stamp !== undefined ? ctx.stamp : (needsStamp ? tools.approvalStamp(name, args, preResolved) : undefined);
        const activeReads = reads || (name === "read_file" && args && typeof args === "object" ? argReads.get(args) : undefined);
        const readHomes = name === "read_file" ? activeReads?.homes ?? new Map() : undefined;
        /** @type {any} */
        let resolvedEdit;
        /** @type {any} */
        let activeCtx = null;
        const guard = (recheck = false) => {
          if (ctx.signal?.aborted) return { failed: true, output: TEXTS.notRunStopped, summary: "Stopped" };
          // Always recheck pinned folders after any wait (lock, setImmediate, rules, backup, applyEdit).
          if (tools.location && !(lookup && activeReads && !recheck ? activeReads.current : tools.location.current(readHomes))) {
            return { failed: true, output: TEXTS.targetChanged, summary: "Workspace changed" };
          }
          // Check before admission and again after edit preflight yields, never partway through a save.
          if (locks.length && ctx.mayStart && !ctx.mayStart()) {
            return { failed: true, output: TEXTS.notRunSteered, summary: "Not run: " + name };
          }
          if (locks.length && readOnly()) return { failed: true, output: TEXTS.readOnly, summary: "Read-only" };
          if (name === "remove_item" && !ctx.reason) {
            // A missing path never reaches delete, even if it appears while we wait.
            const target = tools.resolve(args.path);
            try { fs.lstatSync(target.full); }
            catch (error) {
              if (/** @type {any} */ (error).code === "ENOENT") return { failed: true, summary: "Missing file", output: RESULTS.error(RESULTS.missing(target.shown)) };
            }
            return { failed: true, output: TEXTS.targetChanged, summary: "Target changed" };
          }
          // Always resolve the mutation target fresh inside guard; share only within this single synchronous check.
          const edit = tools.editTarget?.(name, args);
          resolvedEdit = edit;
          if (activeCtx && edit) activeCtx.resolved = edit;
          // read_file makes this check on the very file it is about to stat.
          if (!readHomes && tools.needsApproval(name, args, false, edit) !== (ctx.reason ?? null)) {
            return { failed: true, output: TEXTS.targetChanged, summary: "Target changed" };
          }
          if (stamp !== undefined && tools.approvalStamp(name, args, edit) !== stamp) {
            return { failed: true, output: TEXTS.targetChanged, summary: "Target changed" };
          }
          return null;
        };
        const res = await this.pathLock.withPaths(locks, async () => {
          // Let input queued during preflight run before a fresh locked check.
          const yielded = locks.length > 0 || (lookup && !activeReads);
          if (yielded) await new Promise(resolve => setImmediate(resolve));
          const denied = guard(false);
          if (denied) return denied;
          if (name !== "read_file" || !activeReads) {
            const syncResolved = resolvedEdit ?? (!yielded && name === "symbols" ? preResolved : undefined);
            activeCtx = { ...ctx, guard: () => guard(true), resolved: syncResolved, ...(name === "read_file" && !yielded && preResolved ? { readFile: preResolved } : {}), readHomes };
            return tools.run(name, args, activeCtx);
          }
          // Run parallel reads freely without blocking on earlier reads; Engine._batch claims subfolder rules in request order.
          return tools.run(name, args, { ...ctx, readHomes, readFile: activeReads.files.get(args), readFilePromise: activeReads.promises.get(args), rules: activeReads.rules, deferRules: true });
        }, ctx.signal)
          .catch((error) => {
            if (ctx.signal?.aborted && error === ctx.signal.reason) return guard();
            throw error;
          });
        if ((name === "write_file" || name === "edit_file") && res && !res.failed && res.change?.path) {
          const shown = res.change.shown || path.basename(res.change.path);
          const isFocused = !run || (run.interactive !== false && run.id === this.chat?.id);
          /** @type {any} */
          let timer = null;
          let previewed = false;
          try {
            previewed = await Promise.race([
              this.preview.onFileChanged(res.change.path, {
                bySolder: true,
                shown,
                roots: this.previewRootsFor(res.change.path, run?.id),
                autoOpen: autoPreview() && isFocused && !run?.visual,
              }).catch(() => false),
              new Promise((resolve) => { timer = setTimeout(() => resolve(false), 1500); timer.unref?.(); }),
            ]);
          } finally {
            clearTimeout(timer);
          }
          const rawInfo = previewed ? this.preview.currentInfo() : null;
          const info = rawInfo && path.resolve(rawInfo.full).toLowerCase() === path.resolve(res.change.path).toLowerCase() ? rawInfo : null;
          if (info && ctx?.chat) {
            const epoch = Number(ctx.chat.compaction?.through) || 0;
            const key = info.full.toLowerCase();
            const existing = ctx.chat.previewNoted;
            const bucket = existing && existing.through === epoch && Array.isArray(existing.files)
              ? existing
              : (ctx.chat.previewNoted = { through: epoch, files: [] });
            if (!bucket.files.includes(key)) {
              bucket.files.push(key);
              if (bucket.files.length > 32) bucket.files.splice(0, bucket.files.length - 32);
              const label = tools.shown(info.full) || info.shown || shown;
              res.output = String(res.output ?? "") + RESULTS.previewShown(label, info.kind);
            }
          }
        }
        return res;
      },
      settleEdits: (/** @type {string} */ group) => tools.settleEdits(group),
      needsApproval: (/** @type {string} */ name, /** @type {any} */ args) => {
        const activeReads = reads || (name === "read_file" && args && typeof args === "object" ? argReads.get(args) : undefined);
        if (activeReads && name === "read_file") {
          if (!activeReads.current) return null;
          const file = activeReads.files.get(args);
          if (file) return tools.needsApproval(name, args, false, file);
          if (activeReads.plainInside.has(args) || activeReads.lexInside.has(args)) return null;
          let resolved;
          try { resolved = tools.resolve(args.path, activeReads.homes, activeReads.plain); } catch { return null; }
          if (resolved.inside) activeReads.files.set(args, resolved);
          readMeta.set(args, resolved);
          return tools.needsApproval(name, args, false, resolved);
        }
        if ((name === "edit_file" || name === "write_file" || name === "symbols" || name === "read_file") && args && typeof args === "object" && args.path) {
          let file;
          try { file = tools.resolve(args.path); } catch { return null; }
          const reason = tools.needsApproval(name, args, false, file);
          if (!reason) dispatchResolved.set(args, { name, file });
          else dispatchResolved.delete(args);
          return reason;
        }
        return tools.needsApproval(name, args);
      },
      needsApprovalAsync: (/** @type {string} */ name, /** @type {any} */ args) => {
        if (name !== "read_file" || !args || typeof args !== "object") return undefined;
        const activeReads = reads || argReads.get(args);
        if (!activeReads) return undefined;
        if (!activeReads.current) return Promise.resolve(null);
        const file = activeReads.files.get(args);
        if (file) return Promise.resolve(tools.needsApproval(name, args, false, file));
        if (activeReads.plainInside.has(args)) return Promise.resolve(null);
        const pending = activeReads.approvalPromises.get(args);
        if (pending) return pending;
        return undefined;
      },
      save: (/** @type {any} */ chat) => run?.note ? run.note.save(chat) : this.store.save(chat),
      get inspectChanges() { return run?.visual?.inspectChanges.bind(run.visual); },
      imageUrl: (/** @type {any} */ image) => {
        if (image?.visual) return run?.visual?.urls.get(image) ?? null;
        if (image && Object.hasOwn(image, "route")) return null; // superseded prototype references
        return imageUrl(this.imagesFolder(), image?.file);
      },
    };
  }

  /** What the model is told about the workspace, for either lane: folders, instruction files, rules, docs, skills. */
  promptContext(/** @type {any} */ chat = this.chat, instructionsOnly = false,
    /** @type {{location:any, homes:Map<string,string>}|undefined} */ checked = undefined) {
    const child = this.childRuns.get(chat.id);
    const active = this.runs.get(chat.id)?.tools || child?.tools;
    const location = active?.location || child?.location;
    // The displayed chat can change while a worker is running in a different project.
    const tools = active || this.tools;
    // Reuse only this synchronous location check, never a prior request.
    const homes = checked && location === checked.location ? checked.homes : new Map();
    if (location && location !== checked?.location && !location.current(homes)) throw new Error(TEXTS.targetChanged);
    const instructions = this.instructions(homes);
    // The chat's project: its rules go with the workspace's (when its folder isn't a workspace folder itself, whose
    // rules are there already), named by where they are. Its skills come with the tools' own list (useChat).
    const folder = String((location || chat)?.project || "");
    const atRoot = folder && this.tools.roots().some(root => projectKey(root) === projectKey(folder));
    const project = folder && this.projects.has(folder) ? projectPrompt(folder, atRoot ? [] : this.ruleNames(), homes.get(path.resolve(folder))) : null;
    if (project && !atRoot) {
      const root = this.tools.rootOf(project.path);
      for (const rule of project.rules) {
        const file = path.join(project.path, rule.name);
        instructions.push({ path: root ? path.relative(root, file).split(path.sep).join("/") : file, text: rule.text });
        // Given here, so the first read in that folder doesn't bring the same file along again.
        chat.agentsSeen ??= [];
        if (!chat.agentsSeen.includes(file.toLowerCase())) chat.agentsSeen.push(file.toLowerCase());
      }
    }
    const context = { workspace: this.tools.root(), folders: this.tools.roots(), instructions,
      // The organisation's rules go after the user's, so they read as the more recent instruction.
      rules: [String(solderSettings().get("rules", "") || "").trim(), policy.orgRules].filter(Boolean).join("\n\n") };
    if (instructionsOnly) return context;
    const isReadOnly = readOnly();
    const brainState = !child ? this.brainService?.active(chat) : null;
    return { ...context, docs: this.tools.docsFolders(), allowDelegate: offersDelegation(chat, this.settings(tools)),
      skills: this.skillsOffered(project ? project.path : "", tools, project?.switches, homes).map(({ name, path: file, when }) => ({ name, path: file, when })),
      skillsFolder: isReadOnly ? "" : this.skillsFolder(), readOnly: isReadOnly, hasGit: tools.hasGit(),
      scratchFolder: !isReadOnly && chat?.id ? this.tools.scratchPath(chat.id) : "",
      ...(brainState?.enabled ? { brainIntro: brainState.brainIntro, pcNote: brainState.pcNote } : {}) };
  }

  /** Non-blocking counterpart of `promptContext` for request preparation on slow shares.
   * Verifies pinned location, then reads root instructions, project metadata/rules, skills and git presence concurrently.
   * @param {any} [chat] @param {boolean} [instructionsOnly] @param {{location:any, homes:Map<string,string>}} [checked] @param {any} [step] */
  async promptContextAsync(chat = this.chat, instructionsOnly = false, checked = undefined, step = undefined) {
    const signal = step?.signal;
    signal?.throwIfAborted();
    const child = this.childRuns.get(chat.id);
    const active = this.runs.get(chat.id)?.tools || child?.tools;
    const location = active?.location || child?.location;
    const tools = active || this.tools;
    const homes = checked && location === checked.location ? checked.homes : new Map();
    if (location && location !== checked?.location) {
      const ok = location.currentAsync ? await location.currentAsync(homes, signal) : location.current(homes);
      if (!ok) throw new Error(TEXTS.targetChanged);
    }
    const folder = String((location || chat)?.project || "");
    const atRoot = folder && this.tools.roots().some(root => projectKey(root) === projectKey(folder));
    const hasProject = !!(folder && this.projects.has(folder));
    const isReadOnly = readOnly();
    signal?.throwIfAborted();
    const [instructions, project, rawSkills, writableSkillsFolder, hasGit, orgFolders] = await Promise.all([
      this.instructionsAsync(homes, signal),
      hasProject ? projectPromptAsync(folder, atRoot ? [] : this.ruleNames(), homes.get(path.resolve(folder)), signal) : Promise.resolve(null),
      instructionsOnly ? Promise.resolve(null) : (tools.skillsAsync ? tools.skillsAsync(true, homes, signal) : Promise.resolve(tools.skills(true, homes))),
      instructionsOnly || isReadOnly ? Promise.resolve("") : this.skillsFolderAsync(),
      instructionsOnly ? Promise.resolve(false) : (tools.hasGitAsync ? tools.hasGitAsync(signal) : Promise.resolve(tools.hasGit())),
      instructionsOnly ? Promise.resolve([]) : (this.tools.skillsFoldersAsync ? this.tools.skillsFoldersAsync(policy.orgSkills()) : Promise.resolve(this.tools.skillsFolders(policy.orgSkills()))),
    ]);
    signal?.throwIfAborted();
    if (location && JSON.stringify(this.tools.roots()) !== JSON.stringify(location.roots)) throw new Error(TEXTS.targetChanged);
    if (project && !atRoot) {
      const root = this.tools.rootOf(project.path);
      for (const rule of project.rules) {
        const file = path.join(project.path, rule.name);
        instructions.push({ path: root ? path.relative(root, file).split(path.sep).join("/") : file, text: rule.text });
        chat.agentsSeen ??= [];
        if (!chat.agentsSeen.includes(file.toLowerCase())) chat.agentsSeen.push(file.toLowerCase());
      }
    }
    const context = { workspace: this.tools.root(), folders: this.tools.roots(), instructions,
      rules: [String(solderSettings().get("rules", "") || "").trim(), policy.orgRules].filter(Boolean).join("\n\n") };
    if (instructionsOnly) return context;
    const offeredSkills = this.skillSwitches(project ? project.path : "", rawSkills || [], project?.switches, orgFolders)
      .filter((item) => item.on && offered(item.skill)).slice(0, MAX_SKILLS).map(({ skill: { name, path: file, when } }) => ({ name, path: file, when }));
    const brainState = !child ? this.brainService?.active(chat) : null;
    const result = { ...context, docs: this.tools.docsFolders(), allowDelegate: offersDelegation(chat, this.settings(tools)),
      skills: offeredSkills, skillsFolder: writableSkillsFolder, readOnly: isReadOnly, hasGit,
      scratchFolder: !isReadOnly && chat?.id ? this.tools.scratchPath(chat.id) : "",
      ...(brainState?.enabled ? { brainIntro: brainState.brainIntro, pcNote: brainState.pcNote } : {}) };
    if (step) { step.parent = chat; step.tools = tools; step.location = location; step.homes = homes; step.context = result; }
    return result;
  }

  /**
   * Settings' "I have an idea for a skill, but I don't know how to write it": a new chat where the model interviews you,
   * drafts the skill, and saves it once you agree. Your skills folder is made first if you have none (as /skill does).
   */
  async interviewSkill() {
    if (policy.locked("skillsFolders")) { vscode.window.showInformationMessage("Your organization sets Solder's skills, so you can't add your own."); return; }
    const fresh = Engine.newChat();
    if (!this.runs.canStart(fresh.id, this.countsTowardCap(fresh))) {
      vscode.window.showInformationMessage(`Up to ${this.runs.maxRuns} Tool-lane chats can run at once (Assist chats don't count toward this limit). Wait for one to finish or press Stop first.`);
      return;
    }
    if (!this.skillsFolder()) {
      const folder = DEFAULT_SKILLS();
      try { fs.mkdirSync(folder, { recursive: true }); } catch (error) {
        vscode.window.showInformationMessage(`Solder couldn't make your skills folder (${/** @type {any} */ (error)?.code || error}).`); return;
      }
      if (!(await this.addSkillsFolder(folder))) return;
    }
    this.settingsScreen.close();
    const folder = this.chat.folder || "";
    this.chat = fresh;
    if (folder) this.chat.folder = folder;
    this.chat.title = "Write a skill";
    this._resetPostedLive();
    this.errors.delete(this.chat.id);
    await this.send({ text: SKILL.interview });
  }

  /**
   * A shell code block's Paste in terminal: the code goes into VS Code's terminal for you to run. Solder never runs
   * it: nothing presses Enter (trailing newlines are left off). One line is typed in; several into PowerShell are typed
   * in as one command (below); anywhere else they go through VS Code's own terminal paste, after asking, since some
   * shells run each line as it arrives. The clipboard that paste needs is put back as it was (when it held text).
   * @param {string} text
   */
  async pasteInTerminal(text) {
    // Text only: no control characters (a shell reads some as keys: one runs the line, others rewrite it), so what
    // lands at the prompt is what the panel showed, and nothing runs until you press Enter.
    const code = withoutControls(String(text ?? "")).replace(/\s+$/, "");
    if (!code || code.length > 100_000) return;
    const open = vscode.window.activeTerminal ?? vscode.window.terminals[0];
    const terminal = open ?? vscode.window.createTerminal({ name: "Solder" });
    terminal.show(false);
    const notePasted = () => { this._pastedTerminal = { terminal, at: Date.now(), code }; };
    if (!code.includes("\n")) { terminal.sendText(code, false); notePasted(); return; }
    // Several lines into PowerShell go in as one command, `Invoke-Expression @'…'@` (paste.js). Line by line,
    // PowerShell runs each statement as soon as its line ends: an `if { }` runs before the `else` on the next line
    // arrives, and that line then fails on its own (so does a `catch`, or a `|` or `.Method()` starting a line). Inside
    // the single-quoted here-string nothing is code until its closing line, so it all waits for your Enter and runs as
    // one, as a script would, in your session, so its variables stay. Only where VS Code says the terminal is
    // PowerShell (a terminal just made gets a moment to say). Code with `using` goes in as before, and so does code
    // with a line that would close the here-string early.
    const wrapped = PWSH.has(await terminalShell(terminal, !open)) && !/^\s*using\s/im.test(code) ? powershellWrap(code) : null;
    if (wrapped) {
      terminal.sendText(wrapped, false);
      notePasted();
      return;
    }
    // Several lines: asked about once, first. A shell that takes a paste as one block waits for Enter, but some
    // (Windows PowerShell among them) run each line as it arrives, and nothing here can tell which this terminal is.
    // VS Code's own warning isn't relied on: it can be switched off, and where it's set to always show, ours would
    // only be a second one.
    // Asked in each chat until you say not to there: that's kept with the chat, and goes no further than it.
    const chat = this.chat;
    if (!chat.pasteUnasked && vscode.workspace.getConfiguration("terminal.integrated").get("enableMultiLinePasteWarning") !== "always") {
      const count = code.split("\n").filter((line) => line.trim()).length;
      const pick = await vscode.window.showWarningMessage(`Paste ${count} lines into the terminal?`, { modal: true,
        detail: "Some terminals run each line as it's pasted, without waiting for Enter (Windows PowerShell does). Paste only if you'd run all of it; otherwise copy it and take the lines one at a time." }, "Paste", PASTE_UNASKED);
      if (pick !== "Paste" && pick !== PASTE_UNASKED) return;
      if (pick === PASTE_UNASKED) {
        chat.pasteUnasked = true;
        if (chat.messages.length) await this.store.save(chat);
      }
    }
    // Serialize clipboard borrows so overlapping pastes / selection reads / buffer fallbacks never clobber the user's clipboard.
    await this._withClipboard(async () => {
      // Re-focus the intended terminal after any modal prompt before dispatching workbench.action.terminal.paste.
      terminal.show(false);
      if (vscode.window.activeTerminal && vscode.window.activeTerminal !== terminal) return;
      const before = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => "");
      await vscode.env.clipboard.writeText(code);
      try {
        await vscode.commands.executeCommand("workbench.action.terminal.paste");
        notePasted();
        // Give VS Code's terminal paste handler a moment to consume the clipboard before restoring.
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 250);
          this._clipboard = { before, timer };
        });
      } finally {
        this._clipboard = null;
        const now = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => null);
        if (now === code) await Promise.resolve(vscode.env.clipboard.writeText(before)).catch(() => {});
      }
    });
  }

  /** Serialize all Solder clipboard borrows (paste, terminal selection, buffer fallback) so restores never race. @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  _withClipboard(fn) {
    const run = this._clipboardQueue.catch(() => {}).then(fn);
    this._clipboardQueue = run.then(() => {}, () => {});
    return run;
  }

  /** Keep `this.activeServer` synced to the newest live server entry in `_liveServers`. */
  _syncActiveServer() {
    let latest = null;
    for (const [execution, info] of this._liveServers.entries()) {
      latest = { url: info.url, label: info.label, execution, terminal: info.terminal };
    }
    this.activeServer = latest;
  }

  /** Active clipboard borrow timer handle, cleared on dispose. @type {{before: string, timer: any} | null} */
  _clipboard = null;

  /**
   * VS Code Terminal Shell Integration: start capturing output chunks as soon as a command begins, so
   * `execution.read()` doesn't miss anything before `onDidEndTerminalShellExecution` fires.
   * @param {any} event
   */
  captureTerminalStart(event) {
    const execution = event?.execution;
    if (!execution) return;
    const buf = createCapture();
    const pasted = this._pastedTerminal;
    const fromPaste = !!pasted && pasted.terminal === event.terminal && (Date.now() - pasted.at) < 5 * 60_000;
    const cwd = execution.cwd?.fsPath ? String(execution.cwd.fsPath) : "";
    const confidence = typeof execution.commandLine?.confidence === "number" ? execution.commandLine.confidence : 2;
    const rawCmd = String(execution.commandLine?.value || "").trim();
    const command = (rawCmd ? cleanCommandLine(rawCmd, { confidence, cwd }).command : "") || (fromPaste ? String(pasted.code || "").trim() : "");
    const run = { buf, done: Promise.resolve(), fromPaste, command, confidence, cwd, terminal: event.terminal, ended: false };
    run.done = (async () => {
      if (typeof execution.read !== "function") return;
      let rawTail = "";
      let foundUrl = false;
      try {
        for await (const chunk of execution.read()) {
          boundedAppend(buf, chunk);
          if (!foundUrl && !run.ended) {
            const rawScan = rawTail + chunk;
            rawTail = rawScan.length > 512 ? rawScan.slice(-512) : rawScan;
            const scan = stripAnsi(rawScan);
            const picked = extractLocalhostUrls(scan, { completeOnly: true })[0];
            if (picked && !run.ended) {
              foundUrl = true;
              this._liveServers.set(execution, { url: picked, label: shortHostLabel(picked), terminal: event.terminal });
              this._syncActiveServer();
              this.post();
            }
          }
        }
      } catch { /* stream closed or unsupported shell */ } finally {
        if (this._liveServers.delete(execution)) { this._syncActiveServer(); this.post(); }
      }
    })();
    this._terminalRuns.set(execution, run);
  }

  /**
   * VS Code Terminal Shell Integration: a command finished. Keep its cleaned, truncated output as `lastTerminal`,
   * and auto-attach a single removable chip when the command came from Paste in terminal OR exited non-zero.
   * When `execution.read()` or `execution.commandLine` comes back empty (e.g. Windows PowerShell 5.1 without rich
   * 633;E/633;C hooks, or fast ConPTY bursts), recovers command & output from VS Code's active terminal buffer.
   * @param {any} event
   */
  async captureTerminalEnd(event) {
    const execution = event?.execution;
    if (!execution) return;
    const run = this._terminalRuns.get(execution);
    if (run) run.ended = true;
    if (this._liveServers.delete(execution)) this._syncActiveServer();
    if (run) {
      this._terminalRuns.delete(execution);
      // Give the async stream a brief moment to finish draining after the end event fires.
      await Promise.race([run.done, new Promise((resolve) => setTimeout(resolve, 300))]);
    }
    const pasted = this._pastedTerminal;
    const fromPaste = run ? run.fromPaste : (!!pasted && pasted.terminal === event.terminal && (Date.now() - pasted.at) < 5 * 60_000);
    if (fromPaste && this._pastedTerminal?.terminal === event.terminal) this._pastedTerminal = null;
    const cwd = execution.cwd?.fsPath ? String(execution.cwd.fsPath) : (run?.cwd || "");
    const confidence = typeof execution.commandLine?.confidence === "number"
      ? execution.commandLine.confidence
      : (run ? run.confidence : 2);
    const endCmd = cleanCommandLine(String(execution.commandLine?.value || ""), { confidence, cwd });
    let command = endCmd.command || run?.command || (fromPaste && pasted ? String(pasted.code || "").trim() : "");
    let raw = run ? boundedText(run.buf) : "";
    if (!raw.trim() && endCmd.salvagedOutput) raw = endCmd.salvagedOutput;
    const exitCode = typeof event.exitCode === "number" ? event.exitCode : undefined;
    const failed = typeof exitCode === "number" && exitCode !== 0;
    const limits = terminalLimits(this.settings().cacheDiscount);
    let cut = truncateOutput(raw, limits);
    // Fallback to VS Code's xterm buffer when streaming missed output or command on a failed/pasted command.
    if ((fromPaste || failed) && (!cut.text || !command)
      && event.terminal && event.terminal === vscode.window.activeTerminal
      && (fromPaste || this.view?.visible !== false)) {
      const recovered = await this.readLastTerminalBuffer({ wantCommand: !command, wantOutput: !cut.text, cwd, command, terminal: event.terminal });
      if (recovered) {
        if (!command && recovered.command) command = recovered.command;
        if (!cut.text && recovered.output) cut = truncateOutput(recovered.output, limits);
      }
    }
    const errorSummary = extractErrorSummary(cut.text);
    const info = { command, exitCode, output: cut.text, lines: Math.max(1, cut.lines), totalLines: cut.totalLines, truncated: cut.truncated, extractedLines: cut.extractedLines || 0, errorSummary, cwd, terminal: event.terminal || run?.terminal || null, at: Date.now(), fromPaste };
    this.lastTerminal = info;
    // Never auto-attach a hollow chip when neither command nor output could be captured (user can still click >_).
    if (fromPaste || (failed && !!(command || cut.text))) this.attachTerminal(info, { auto: true });
    else this.post();
  }

  /**
   * Attach terminal output (or selection) as a removable chip above the composer.
   * Always keeps at most one terminal chip — whichever is latest — so terminal chips never stack up.
   * @param {{command?: string, exitCode?: number, output: string, lines?: number, cwd?: string, selection?: boolean, errorSummary?: string}} info
   * @param {{auto?: boolean}} [options]
   */
  attachTerminal(info, { auto = false } = {}) {
    const text = formatTerminalText(info);
    const lines = info.lines || Math.max(1, text.split("\n").length);
    const label = terminalLabel({ command: info.command, exitCode: info.exitCode, lines, selection: !!info.selection });
    const failed = typeof info.exitCode === "number" && info.exitCode !== 0;
    const errorSummary = info.errorSummary || (failed ? extractErrorSummary(info.output) : "");
    const next = { id: attachmentId(), kind: "terminal", name: "Terminal", command: info.command || "", label, lines, text, exitCode: info.exitCode, failed, selection: !!info.selection, errorSummary, autoTerminal: auto };
    const list = this.attachments.filter((a) => a.kind !== "terminal");
    if (list.length >= MAX_ATTACHMENTS) {
      if (!auto) vscode.window.showInformationMessage(`Up to ${MAX_ATTACHMENTS} things can go with one message.`);
      return null;
    }
    list.push(next);
    this.attachments = list;
    this.post();
    return next;
  }

  /** Inspect open VS Code terminals for shell-integration availability (numbers only, safe for diagnostics). */
  terminalShellStatus() {
    const terms = Array.isArray(vscode.window.terminals) ? vscode.window.terminals : [];
    const withIntegration = terms.filter((t) => !!(/** @type {any} */ (t).shellIntegration)).length;
    return { open: terms.length, withIntegration };
  }

  /**
   * Copy any active terminal selection without clobbering the user's clipboard.
   * Works even when VS Code Terminal Shell Integration is inactive or blocked (cmd.exe, locked-down PowerShell).
   */
  async readTerminalSelection() {
    const selected = await this._withClipboard(async () => {
      let picked = "";
      const sentinel = `__solder_clip_sentinel_${crypto.randomBytes(8).toString("hex")}__`;
      let lastWritten = sentinel;
      const before = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => "");
      try {
        await vscode.env.clipboard.writeText(sentinel);
        await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
        const copied = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => sentinel);
        if (copied !== sentinel) {
          lastWritten = copied;
          if (copied.trim()) picked = copied;
        }
      } catch { /* no selection or terminal inactive */ } finally {
        const now = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => null);
        if (now === sentinel || now === lastWritten) await Promise.resolve(vscode.env.clipboard.writeText(before)).catch(() => {});
      }
      return picked;
    });
    if (!selected) return null;
    const cut = truncateOutput(selected, terminalLimits(this.settings().cacheDiscount));
    return cut.text ? { output: cut.text, lines: Math.max(1, cut.lines), selection: true, errorSummary: extractErrorSummary(cut.text) } : null;
  }

  /**
   * Read the last command and/or its output from the active terminal's xterm buffer via VS Code's shell-integration
   * copy commands without stealing focus or clobbering the clipboard.
   * @param {{wantCommand?: boolean, wantOutput?: boolean, cwd?: string, command?: string, terminal?: any}} [options]
   */
  async readLastTerminalBuffer({ wantCommand = true, wantOutput = true, cwd = "", command = "", terminal = null } = {}) {
    if (!wantCommand && !wantOutput) return null;
    if (!vscode.window.activeTerminal) return null;
    if (terminal && vscode.window.activeTerminal !== terminal) return null;
    const { gotCmd, gotOut } = await this._withClipboard(async () => {
      if (!vscode.window.activeTerminal || (terminal && vscode.window.activeTerminal !== terminal)) return { gotCmd: "", gotOut: "" };
      const sentinel = `__solder_clip_sentinel_${crypto.randomBytes(8).toString("hex")}__`;
      const before = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => "");
      let c = "";
      let o = "";
      let lastWritten = sentinel;
      try {
        if (wantCommand) {
          await vscode.env.clipboard.writeText(sentinel);
          lastWritten = sentinel;
          await vscode.commands.executeCommand("workbench.action.terminal.copyLastCommand");
          const got = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => sentinel);
          if (got !== sentinel) { lastWritten = got; if (got.trim()) c = got; }
        }
        if (wantOutput) {
          await vscode.env.clipboard.writeText(sentinel);
          lastWritten = sentinel;
          await vscode.commands.executeCommand("workbench.action.terminal.copyLastCommandOutput");
          const got = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => sentinel);
          if (got !== sentinel) { lastWritten = got; if (got.trim()) o = got; }
        }
      } catch { /* unavailable or no completed command in active terminal */ } finally {
        const now = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => null);
        if (now === sentinel || now === lastWritten) await Promise.resolve(vscode.env.clipboard.writeText(before)).catch(() => {});
      }
      return { gotCmd: c, gotOut: o };
    });
    if (!gotCmd && !gotOut) return null;
    const cleanedCmd = gotCmd ? cleanCommandLine(gotCmd, { confidence: 0, cwd }) : { command: "", salvagedOutput: "" };
    const knownCmd = cleanedCmd.command || command;
    if (gotOut) {
      const parsed = parseBufferCapture(gotOut, { command: knownCmd, cwd, outputOnly: true });
      return { command: knownCmd || parsed.command, output: parsed.output || cleanedCmd.salvagedOutput };
    }
    return { command: knownCmd, output: cleanedCmd.salvagedOutput };
  }

  /**
   * Resolve the best available last-command record for manual attach actions (`>_`, right-click, Command Palette):
   * enriches `lastTerminal` from the active terminal buffer only when it belongs to the same terminal, or reads
   * directly from the active terminal if a command finished before Solder opened.
   */
  async resolveLastTerminal() {
    const active = /** @type {any} */ (vscode.window.activeTerminal);
    const activeCwd = active?.shellIntegration?.cwd?.fsPath ? String(active.shellIntegration.cwd.fsPath) : "";
    const limits = terminalLimits(this.settings().cacheDiscount);
    if (this.lastTerminal) {
      let info = this.lastTerminal;
      const sameTerminal = !info.terminal || info.terminal === active;
      if ((!info.output || !info.command) && active?.shellIntegration && sameTerminal) {
        const recovered = await this.readLastTerminalBuffer({
          wantCommand: !info.command, wantOutput: !info.output, cwd: info.cwd || activeCwd, command: info.command || "", terminal: active,
        });
        if (recovered && (recovered.command || recovered.output)) {
          const cut = recovered.output && !info.output ? truncateOutput(recovered.output, limits) : null;
          info = {
            ...info,
            command: info.command || recovered.command || "",
            ...(cut ? { output: cut.text, lines: Math.max(1, cut.lines), totalLines: cut.totalLines, truncated: cut.truncated, extractedLines: cut.extractedLines || 0, errorSummary: extractErrorSummary(cut.text) } : {}),
          };
          this.lastTerminal = info;
        }
      }
      if (info.command || info.output) return info;
      return null;
    }
    if (!active?.shellIntegration) return null;
    const recovered = await this.readLastTerminalBuffer({ wantCommand: true, wantOutput: true, cwd: activeCwd, terminal: active });
    if (!recovered || (!recovered.command && !recovered.output)) return null;
    const cut = truncateOutput(recovered.output, limits);
    const info = { command: recovered.command, exitCode: undefined, output: cut.text, lines: Math.max(1, cut.lines), totalLines: cut.totalLines, truncated: cut.truncated, extractedLines: cut.extractedLines || 0, errorSummary: extractErrorSummary(cut.text), cwd: activeCwd, terminal: active, at: Date.now(), fromPaste: false };
    this.lastTerminal = info;
    return info;
  }

  /**
   * Composer's Terminal button (beside the paperclip): grabs the active terminal selection first (works even without
   * shell integration), else attaches the last captured terminal command (replaces any existing terminal chip),
   * else explains clearly why nothing was captured.
   */
  async attachFromTerminalButton() {
    const picked = await this.readTerminalSelection();
    if (picked) {
      this.attachTerminal(picked, { auto: false });
      this.view?.webview.postMessage({ type: "focusInput" });
      return;
    }
    const info = await this.resolveLastTerminal();
    if (info) {
      this.attachTerminal(info, { auto: false });
      this.view?.webview.postMessage({ type: "focusInput" });
      return;
    }
    const status = this.terminalShellStatus();
    if (status.open > 0 && status.withIntegration === 0) {
      vscode.window.showInformationMessage(
        "VS Code Terminal Shell Integration isn't active in your open terminal (common in cmd.exe or locked-down PowerShell). " +
        "Highlight lines in the terminal and click this button again (or right-click → Solder), or enable terminal.integrated.shellIntegration.enabled."
      );
      return;
    }
    if (this.lastTerminal) {
      vscode.window.showInformationMessage(
        "VS Code didn't capture the command or output from your last terminal run (common when PowerShell's PSReadLine hook wasn't active). " +
        "Highlight the lines in the terminal and click this button again (or right-click → Solder)."
      );
      return;
    }
    vscode.window.showInformationMessage("Run a command in VS Code's integrated terminal (or highlight terminal lines) first, then click again to attach its output.");
  }

  /** One-click Fix / Explain action on an attached terminal chip above the composer. @param {string} id @param {"fix" | "explain"} action */
  async terminalAction(id, action) {
    if (this.isChatBusy(this.chat.id)) return;
    const found = this.attachments.find((a) => a.id === id && a.kind === "terminal");
    if (!found) return;
    if (action === "fix" && readOnly()) {
      vscode.window.showInformationMessage("Solder is in read-only mode. Use Explain, or turn on Enable tools to fix code.");
      return;
    }
    await this.send({ text: action === "fix" ? TERMINAL.fix : TERMINAL.explain });
  }

  /** Resource root folders allowed for a Live Preview of `fullPath` (workspace root and chat scratch folder). @param {string} fullPath @param {string} [forChatId] */
  previewRootsFor(fullPath, forChatId = this.chat?.id) {
    const scratch = forChatId ? this.tools.scratchPath(forChatId) : "";
    return [this.tools.rootOf(fullPath), this.tools.root(), scratch].filter(Boolean);
  }

  /** Open a local HTML, SVG, or Markdown file in Solder's Managed Live Preview (workspace or scratch area only). @param {string} fullPath @param {{focus?: boolean}} [options] */
  async openPreviewFile(fullPath, { focus = true } = {}) {
    return (await this.previewFileOutcome(fullPath, { focus })).ok;
  }

  /**
   * Open a local HTML, SVG, or Markdown file in Live Preview, and say why not when it can't. A file in the workspace or
   * a scratch area opens as usual. `outside` is passed only by the user's own Preview command, once they've agreed: a
   * file elsewhere (or any file, in a window with no folder) then opens static, its scripts off and only its folder readable.
   * @param {string} fullPath @param {{focus?: boolean, outside?: boolean}} [options]
   * @returns {Promise<{ok: boolean, problem?: import("./preview-host.js").PreviewProblem}>}
   */
  async previewFileOutcome(fullPath, { focus = true, outside = false } = {}) {
    if (!isPreviewablePath(fullPath)) return { ok: false, problem: "unsupported" };
    const full = path.resolve(fullPath);
    const realFull = realPath(full);
    const roots = this.previewRootsFor(full);
    const wsRoots = this.tools.roots();
    const scratchAreas = [this.tools.scratchDir, this.chat?.id ? this.tools.scratchPath(this.chat.id) : "", this.tools.scratchRoot()].filter(Boolean);
    const inWorkspace = wsRoots.some((root) => within(full, root) && within(realFull, realPath(root)));
    const inScratch = scratchAreas.some((root) => within(full, root) && within(realFull, realPath(root)));
    const shown = this.tools.shown(full);
    if (!inWorkspace && !inScratch) {
      if (!outside) return { ok: false, problem: "outside" };
      return this.preview.open(full, { shown, focus, auto: false, roots: [path.dirname(full)], scripts: false });
    }
    if (inScratch && !roots.some((root) => within(full, root) && within(realFull, realPath(root)))) {
      roots.push(path.dirname(full));
    }
    return this.preview.open(full, { shown, focus, auto: false, roots });
  }

  /** @param {string} full */
  openVisualPreview(full) {
    try {
      if (!full || this.isChatBusy()) throw new Error("Open a saved HTML or SVG file with an idle chat first.");
      this.preview.openVisual(new VisualPreview(this, full, attachmentId, MAX_ATTACHMENTS));
    } catch (error) { vscode.window.showWarningMessage(/** @type {Error} */ (error).message); }
  }

  /** Live Preview text only. No image capability or capture permission is conferred. */
  async addPreviewSelection() {
    try {
      const full = this.preview.currentFile();
      if (!full || this.isChatBusy()) throw new Error("Select text in Live Preview of a local HTML file, with the chat idle.");
      const local = new VisualPreview(this, full, attachmentId, MAX_ATTACHMENTS);
      const { hash } = local.source(true);
      const scope = local.scope();
      if (hash !== this.preview.renderedHash) throw new Error(STALE);
      const result = await this.preview.selection();
      const text = selected(result);
      if (!result || !text) throw new Error("Select text in an HTML Live Preview first.");
      await vscode.commands.executeCommand("solder.chat.focus");
      if (!(await this.showChat())) return;
      if (!result.current() || local.source(true).hash !== hash || scope !== local.scope() || this.isChatBusy()) throw new Error(STALE);
      if (this.attachments.length >= MAX_ATTACHMENTS) throw new Error("Remove an attachment first.");
      this.attachments.push(selectionChip(attachmentId(), local.shown, text));
      this.post();
      this.focusInput();
    } catch (error) { vscode.window.showWarningMessage(/** @type {Error} */ (error).message); }
  }

  /**
   * Attach captured Live Preview JS/console errors as a removable chip above the composer (at most one preview chip).
   * @param {{full: string, shown: string, errors: any[]}} info @param {{auto?: boolean}} [options]
   */
  attachPreviewErrors(info, { auto = true } = {}) {
    if (!info || !Array.isArray(info.errors) || !info.errors.length) return null;
    const text = formatPreviewErrors(info.shown, info.errors);
    const lines = Math.max(1, text.split("\n").length);
    const label = previewChipLabel(info.shown, info.errors);
    const errorSummary = String(info.errors[0]?.message || "").slice(0, 140);
    const next = {
      id: attachmentId(),
      kind: "preview",
      name: info.shown || "preview",
      full: info.full || "",
      label,
      lines,
      text,
      failed: true,
      errorSummary,
      autoPreview: auto,
    };
    const list = this.attachments.filter((a) => a.kind !== "preview");
    if (list.length >= MAX_ATTACHMENTS) {
      if (!auto) vscode.window.showInformationMessage(`Up to ${MAX_ATTACHMENTS} things can go with one message.`);
      return null;
    }
    list.push(next);
    this.attachments = list;
    this.post();
    return next;
  }

  /** Clear any auto-attached Live Preview error chip once a reload runs cleanly with 0 errors. @param {string} full */
  clearAutoPreviewErrors(full) {
    const key = full ? path.resolve(full).toLowerCase() : "";
    const before = this.attachments.length;
    this.attachments = this.attachments.filter((a) => {
      if (a.kind !== "preview" || !a.autoPreview) return true;
      const aKey = a.full ? path.resolve(a.full).toLowerCase() : "";
      return key && aKey ? aKey !== key : false;
    });
    if (this.attachments.length !== before) this.post();
  }

  /** Editor-title warning button on Live Preview: focus Solder and attach current preview errors. */
  async attachCurrentPreviewErrors() {
    const chatId = this.chat.id;
    const info = this.preview.currentErrors();
    if (!info) {
      vscode.window.showInformationMessage("Solder: no runtime or console errors recorded in the current Live Preview.");
      return;
    }
    await vscode.commands.executeCommand("solder.chat.focus");
    if (!(await this.showChat(chatId)) || !this.stillInChat(chatId)) return;
    this.attachPreviewErrors(info, { auto: false });
    this.view?.webview.postMessage({ type: "focusInput" });
  }

  /** One-click Fix / Explain action on an attached Live Preview error chip above the composer. @param {string} id @param {"fix" | "explain"} action */
  async previewAction(id, action) {
    if (this.isChatBusy(this.chat.id)) return;
    const found = this.attachments.find((a) => a.id === id && a.kind === "preview");
    if (!found) return;
    if (action === "fix" && readOnly()) {
      vscode.window.showInformationMessage("Solder is in read-only mode. Use Explain, or turn on Enable tools to fix code.");
      return;
    }
    await this.send({ text: action === "fix" ? PREVIEW.fix : PREVIEW.explain });
  }

  /** Attach the last captured terminal command output on demand (even when exit code was 0). */
  async attachLastTerminal() {
    const chatId = this.chat.id;
    const info = await this.resolveLastTerminal();
    if (!info) {
      const status = this.terminalShellStatus();
      vscode.window.showInformationMessage(status.open > 0 && status.withIntegration === 0
        ? "VS Code Terminal Shell Integration isn't active in your open terminal. Highlight text in the terminal and right-click → Solder, or enable terminal.integrated.shellIntegration.enabled."
        : this.lastTerminal
          ? "VS Code didn't capture the command or output from your last terminal run. Highlight text in the terminal and right-click → Solder."
          : "Solder hasn't captured a terminal command yet. Run a command in VS Code's integrated terminal (with shell integration enabled) first.");
      return;
    }
    await vscode.commands.executeCommand("solder.chat.focus");
    if (!(await this.showChat(chatId)) || !this.stillInChat(chatId)) return;
    this.attachTerminal(info, { auto: false });
    this.view?.webview.postMessage({ type: "focusInput" });
  }

  /**
   * From the terminal's right-click menu: copy any selected text in the terminal (without clobbering the clipboard),
   * or fall back to the last captured command output. "add" attaches it as a chip; "explain" and "fix" send it right away.
   * @param {"explain" | "fix" | "add"} kind
   */
  async fromTerminal(kind) {
    const chatId = this.chat.id;
    const info = (await this.readTerminalSelection()) || (await this.resolveLastTerminal());
    if (!info) {
      vscode.window.showInformationMessage("Select text in the terminal first, or run a command in VS Code's integrated terminal.");
      return;
    }
    await vscode.commands.executeCommand("solder.chat.focus");
    if (!(await this.showChat(chatId)) || !this.stillInChat(chatId)) return;
    if (kind === "add") {
      this.attachTerminal(info, { auto: false });
      this.view?.webview.postMessage({ type: "focusInput" });
      return;
    }
    this.attachTerminal(info, { auto: false });
    await this.send({ chatId, text: kind === "fix" ? TERMINAL.fix : TERMINAL.explain });
  }

  /**
   * A message of yours, from its bubble: Delete takes it out with its turn; Edit takes it and everything after it, and
   * puts what you typed back in the box. Files the turns changed stay as they are. It asks first when more than the
   * message and its own reply would go.
   * @param {boolean} edit @param {number} index
   */
  async changeMessage(edit, index) {
    const chat = this.chat;
    if (this.isChatBusy(chat.id)) { vscode.window.showInformationMessage("Solder is working in this chat. Stop it first, or wait until it's done."); return; }
    const message = chat.messages[index];
    if (!message || message.role !== "user" || message.meta?.resume) return;
    if (chat.compaction && index < chat.compaction.through) { vscode.window.showInformationMessage("This message has been summarised, so it can't be changed."); return; }
    const later = laterMessages(chat, index);
    const ask = !edit ? "Delete this message and its reply? Files Solder changed stay as they are."
      : later ? `Edit this message? The ${later === 1 ? "message" : `${later} messages`} after it, and ${later === 1 ? "its reply" : "their replies"}, are removed too. Files Solder changed stay as they are.` : "";
    if (ask) {
      const button = edit ? "Edit" : "Delete";
      if ((await vscode.window.showWarningMessage(ask, { modal: true }, button)) !== button) return;
    }
    if (this.chat !== chat || this.isChatBusy(chat.id) || this.syncChat() !== "same" || chat.messages[index] !== message) {
      this.post();
      return;
    }
    const back = edit ? this.editAttachments(message) : [];
    if (!back) return;
    const before = { ...chat, messages: chat.messages.slice() };
    if (chat.usage) before.usage = { ...chat.usage };
    if (chat.cachePrefix) before.cachePrefix = { ...chat.cachePrefix };
    const typed = removeTurn(chat, index, edit);
    if (typed === null) return;
    (this.editing ??= new Set()).add(chat.id);
    this.preview.visual?.revoke();
    // Reserve the space in place. A picker opened before Edit holds this array,
    // and must see the same count, files and byte limit while the save settles.
    for (const a of back) if (a.kind === "image") (this.reservedImages ??= new WeakSet()).add(a);
    if (back.length) this.attachments.unshift(...back);
    this._itemsGen++;
    if (!chat.messages.length && chat.usage) { chat.usage.context = 0; chat.usage.assistContext = 0; }
    let saved = false;
    try {
      await this.store.save(chat, { strict: true });
      saved = true;
    } catch (error) {
      Object.assign(chat, before);
      const list = this.drafts.get(chat.id);
      if (list && back.length) {
        // Keep later additions, including those made while another chat was open.
        for (let i = list.length - 1; i >= 0; i--) if (back.includes(list[i])) list.splice(i, 1);
      }
      this._itemsGen++;
      throw error;
    } finally {
      for (const a of back) this.reservedImages?.delete(a);
      this.editing.delete(chat.id);
      if (this.chat === chat) {
        this.brainService?.clearChat(chat.id);
        this.useChat(chat);
      }
      if (!saved) this.post();
    }
    this.subagents?.threads?.prune(chat, index);
    this.forgetGrants(chat.id);
    this.errors.delete(chat.id);
    if (edit) {
      this.deliverDraftReply({ type: "editText", chatId: chat.id, text: typed === CONTEXT.attachedOnly ? "" : typed });
    }
    this.trackDraft(chat);
    this.post();
  }

  /** Plan the merge before touching history. The newer draft wins ties. @param {any} message */
  editAttachments(message) {
    const draft = this.attachments.filter(a => !(a.visual && a.kind === "image"));
    // Confirm both retained and returning images against disk. A warm URL or
    // stale byte count must not authorize deleting the original turn.
    let left = MAX_MESSAGE_IMAGE_BYTES;
    for (const a of draft) if (a.kind === "image") {
      const url = imageUrl(this.imagesFolder(), a.file, true);
      if (!url) {
        vscode.window.showInformationMessage("A draft image is unavailable. Remove it or attach it again before editing.");
        return null;
      }
      left -= Buffer.byteLength(url.slice(url.indexOf(",") + 1), "base64");
    }
    if (left < 0) {
      vscode.window.showInformationMessage("The attached images together are too large. The message and draft are unchanged.");
      return null;
    }
    const seen = new Set(draft.map(attachmentKey));
    /** @type {any[]} */
    const back = [];
    for (const a of Array.isArray(message.meta?.attachments) ? message.meta.attachments : []) {
      if (!a || a.visual || (a.kind === "image" && (Object.hasOwn(a, "route") || this.onAssistModel()))) continue;
      const key = attachmentKey(a);
      if (key && seen.has(key)) continue;
      seen.add(key);
      if (draft.length + back.length >= MAX_ATTACHMENTS) {
        vscode.window.showInformationMessage("Remove some draft attachments before editing this message.");
        return null;
      }
      const copy = { ...a, id: attachmentId() };
      if (a.kind === "image") {
        // The saved descriptor can be stale. Count the bytes actually available to Send.
        const url = imageUrl(this.imagesFolder(), a.file, true);
        if (!url) {
          vscode.window.showInformationMessage("An image in that message is unavailable. The message was left unchanged.");
          return null;
        }
        copy.bytes = Buffer.byteLength(url.slice(url.indexOf(",") + 1), "base64");
        left -= copy.bytes;
        if (left < 0) {
          vscode.window.showInformationMessage("The attached images together are too large. The message and draft are unchanged.");
          return null;
        }
        copy.full = path.join(this.imagesFolder(), a.file);
      }
      back.push(copy);
    }
    return back;
  }

  /** @param {any} payload */
  deliverDraftReply(payload) {
    const receipt = crypto.randomBytes(16).toString("hex");
    const reply = { ...payload, receipt };
    (this.draftReplies ??= new Map()).set(receipt, reply);
    if (this.view) void this.tryPost(this.view, reply);
  }

  replayDraftReplies() {
    if (this.view) for (const reply of this.draftReplies?.values() || []) void this.tryPost(this.view, reply);
  }

  /** Offered when Send was held for a returned message, its replay went unanswered, and Send was pressed again. */
  async offerPanelReload() {
    const choice = await vscode.window.showWarningMessage("A message Solder put back in this chat's box hasn't arrived, so Send waits for it. "
      + "Reload the panel to bring it in. What's in the box stays.", "Reload panel");
    if (choice === "Reload panel") this.reloadView();
  }

  /** Load the panel's page again, as VS Code does when it restores the view. The new page starts from what the old one
   * saved (its boxes and the returned messages it already took), says it's ready, and is sent the state and every
   * returned message not yet taken. @returns {boolean} */
  reloadView() {
    if (!this.view || !this._media) return false;
    this.view.webview.html = this.html(this.view.webview, this._media);
    return true;
  }

  forgetDraft(id) {
    this.brainService?.clearChat(id);
    this.compactHolds?.delete(id);
    this.drafts.delete(id);
    this.draftChats?.delete(id);
    this.composerDrafts?.delete(id);
    for (const [receipt, reply] of this.draftReplies || []) {
      if (reply.chatId === id || reply.target === id) this.draftReplies.delete(receipt);
    }
  }

  // ------------------------------------------------------------------ projects --

  /** The instruction file names, as the setting gives them (plain names only). */
  ruleNames() {
    return plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"]));
  }

  /**
   * A chat's project, read from its folder: null when the chat has none, the folder isn't on your list (you haven't
   * said yes to it), or it isn't a project any more. @param {any} chat
   */
  projectOf(chat) {
    const folder = String(chat?.project || "");
    if (!folder || !this.projects.has(folder)) return null;
    return readProject(folder, this.ruleNames());
  }

  /**
   * Where a chat works, for the tools. Mostly the chat's own folder as saved (relative to the window's first folder,
   * or a full path). Two cases need more: a folder saved relative to another window's first folder is that folder,
   * not one of the same name here; and a project's chat with no folder of its own works in its project.
   * @param {any} chat @returns {string} "" for the whole workspace
   */
  folderOf(chat) {
    const folder = String(chat?.folder || "");
    const roots = this.tools.roots();
    const root = roots[0] || "";
    if (folder) {
      if (path.isAbsolute(folder)) return folder;
      const home = String(chat.home || "");
      return home && root && path.isAbsolute(home) && projectKey(home) !== projectKey(root) ? path.join(home, folder) : folder;
    }
    const project = chat?.project && this.projects.has(chat.project) ? path.resolve(chat.project) : "";
    return project && (roots.length !== 1 || projectKey(project) !== projectKey(root)) ? project : "";
  }

  /**
   * A chat's working folder and its project's skills, for the tools: set for the chat a task runs in (and the one
   * shown, when nothing runs). An organization that sets the skills leaves no room for a project's. @param {any} chat
   */
  useChat(chat) {
    if (this.preview?.visual && this.preview.visual.chat !== this.chat) this.preview.close();
    // Active tasks hold their own isolated `WorkspaceTools` clone created by `toolsFor(chat)`, so the root `this.tools`
    // can safely follow whichever chat is open in the panel without moving files out from under a running task.
    this.tools.useFolder(this.folderOf(chat));
    this.tools.scratchDir = chat?.id ? this.tools.scratchPath(chat.id) : "";
    this.tools.attached = this.attachedPaths(chat);
    // No file is read here (this runs on every redraw): where the skills would be is enough.
    const folder = String(chat?.project || "");
    this.tools.projectSkills = folder && this.projects.has(folder) && !policy.locked("skillsFolders") ? skillsFolder(path.resolve(folder)) : "";
  }

  /**
   * Whether a chat works in a folder this window's workspace doesn't have (a project's whose folder you chose not to
   * add here, or a folder from another window): its paths would otherwise land in this window's first folder, where
   * a file of the same name may be. Says so when it does. @param {any} chat
   */
  folderMissing(chat) {
    const folder = this.folderOf(chat);
    if (!folder || !path.isAbsolute(folder) || !this.tools.root() || this.tools.rootOf(path.resolve(folder))) return false;
    vscode.window.showInformationMessage(`Solder: this chat works in ${folder}, which isn't in this window's workspace. Choose its folder again (the folder chip) to add it, or open that folder in a window of its own.`);
    return true;
  }

  /**
   * A chat's working folder as a full path, when it's in this window's workspace and there; "" otherwise. (Not the
   * tools' resolve: that starts from the working folder already, and would put it in twice.) @param {any} chat
   */
  chatFolderPath(chat) {
    const folder = this.folderOf(chat);
    const root = this.tools.root();
    if (!folder || (!root && !path.isAbsolute(folder))) return "";
    const full = path.isAbsolute(folder) ? path.resolve(folder) : path.resolve(root, folder);
    return this.tools.rootOf(full) && fs.existsSync(full) ? full : "";
  }

  /** Async variant of `chatFolderPath` so picker dialogs avoid blocking the UI thread on slow shares. @param {any} chat */
  async chatFolderPathAsync(chat) {
    const folder = this.folderOf(chat);
    const root = this.tools.root();
    if (!folder || (!root && !path.isAbsolute(folder))) return "";
    const full = path.isAbsolute(folder) ? path.resolve(folder) : path.resolve(root, folder);
    return this.tools.rootOf(full) && (await fileExistsAsync(full)) ? full : "";
  }

  /** A drive letter can be a slow mapped share too. Show the basename
   * immediately, then update the label if this list entry is still current.
   * @param {string} folder */
  projectName(folder) {
    const key = projectKey(folder);
    const entry = this.projectNames.get(key) || { name: path.basename(folder) || folder, missing: false, at: 0, pending: undefined };
    this.projectNames.set(key, entry);
    if (!entry.pending && Date.now() - entry.at >= 15_000 && this.projectsView?.page !== folder) {
      entry.pending = projectLabelAsync(folder).then(label => {
        if (this.projectNames.get(key) !== entry || !this.projects.has(folder)) return;
        const name = label ?? path.basename(folder);
        const missing = label === null;
        this.projectNames.set(key, { name, missing, at: Date.now() });
        if (name !== entry.name || missing !== entry.missing) this.post();
      }).catch(() => {}).finally(() => { entry.pending = undefined; });
    }
    return entry.name;
  }

  /**
   * Skills with their switches. A skill can be switched off everywhere (the skillsOff setting), and on or off in one
   * project whatever it is elsewhere (the project's own switches, in its file, so they travel with it). The
   * organization's skills are always on.
   * @param {string} [project] the folder of the project the chat is in ("" for none)
   * @param {import("./skills.js").Skill[]} [list] the skills (the ones the tools would offer now, otherwise)
   * @param {Record<string, boolean>} [switches] from this prompt's project metadata
   * @param {string[]} [orgFolders] configured paths when drawing an already loaded page
   */
  skillSwitches(project = "", list = this.tools.skills(), switches, orgFolders = this.tools.skillsFolders(policy.orgSkills())) {
    const org = orgFolders.map((folder) => folder.toLowerCase());
    const off = offNames(solderSettings().get("skillsOff", []));
    const own = project && this.projects.has(project) ? switches ?? projectSwitches(project) : {};
    return list.map((skill) => {
      const isOrg = org.includes(path.dirname(skill.path).toLowerCase());
      const everywhere = isOrg || switchedOn(skill.name, off);
      return { skill, org: isOrg, everywhere, on: isOrg || switchedOn(skill.name, off, own) };
    });
  }

  /** The skills the model is told about: those that say when to use them and are switched on, up to MAX_SKILLS. @param {string} [project] */
  skillsOffered(project = "", tools = this.tools, /** @type {Record<string, boolean> | undefined} */ switches = undefined,
    /** @type {Map<string,string>|undefined} */ homes = undefined) {
    return this.skillSwitches(project, tools.skills(true, homes), switches).filter((item) => item.on && offered(item.skill)).slice(0, MAX_SKILLS).map((item) => item.skill);
  }

  /**
   * A skill's switch on a project's page: on or off in that project. A switch that says what the skill is everywhere
   * anyway is taken away, so the project follows your own switch again. @param {string} folder @param {string} name @param {boolean} on
   */
  switchProjectSkill(folder, name, on) {
    if (!this.projects.has(folder)) return;
    const found = this.skillSwitches("", [...this.tools.skills(false), ...(readProject(folder, [])?.skills || [])]).find((item) => item.skill.name.toLowerCase() === name.trim().toLowerCase());
    if (!found || found.org) return;
    try { setProjectSwitch(folder, found.skill.name, on === found.everywhere ? null : on); }
    catch (error) { this.projectNotice(error instanceof Error ? error.message : String(error), "bad"); return; }
    this.projectChanged(folder);
    this.post();
  }

  /** Open the Projects screen (the list, or one project's page). @param {string} [page] a project's folder */
  openProjects(page = "") {
    this.settingsScreen.close();
    this.foundCache = null; // opened afresh: look again
    this.projectsView = { page: page && this.projects.has(page) ? path.resolve(page) : "", skillForm: false, notice: "", noticeKind: "" };
    this.post();
  }

  /**
   * A project in this window that isn't one of yours, shown read-only before you decide: its name, its rules and its
   * skills, and nothing to change. Only a folder that's a project, found in this window (so the page can't be pointed
   * at just any folder), or one you picked yourself in the folder picker; every action on a project still asks that
   * it's on your list.
   * @param {string} folder @param {boolean} [picked] chosen by you in VS Code's folder picker (not named by the panel)
   */
  previewProject(folder, picked = false) {
    if (!folder || this.projects.has(folder) || !isProject(folder)) return;
    if (!picked && !this.foundProjects().some((item) => projectKey(item.path) === projectKey(folder))) return;
    this.settingsScreen.close();
    this.projectsView = { page: path.resolve(folder), preview: true, skillForm: false, notice: "", noticeKind: "" };
    this.post();
  }

  closeProjects() {
    this.projectsView = null;
    this._pageRead?.abort();
    this.post();
  }

  /**
   * Ensure the chat view is visible before an explicit user-invoked chat action runs.
   * Waits for any pending Settings save; if Guided Setup is active or Settings/Projects
   * has an unsaved form or validation error, keeps that screen visible and warns instead
   * of losing edits or starting work behind the overlay.
   * @param {string} [chatId] recipient of a command begun before focus or validation
   * @returns {Promise<boolean>}
   */
  async showChat(chatId) {
    if (typeof this.settingsScreen?.waitForPendingSaves === "function") {
      await this.settingsScreen.waitForPendingSaves();
    }
    if (chatId && !this.stillInChat(chatId)) return false;
    const setupOpen = !!this.setup?.view;
    const settingsView = this.settingsScreen?.view;
    const projectsView = this.projectsView;
    const invalid = Object.keys(settingsView?.rejected || {}).length > 0;
    const settingsBlocked = !!settingsView && (
      !!settingsView.skillForm ||
      !!settingsView.checking ||
      !!settingsView.keyDirty ||
      invalid
    );
    const projectsBlocked = !!projectsView?.skillForm;
    if (setupOpen || settingsBlocked || projectsBlocked) {
      const what = setupOpen ? "Guided setup" : settingsBlocked ? "Settings" : "Projects";
      const detail = invalid
        ? "Correct the rejected setting or choose Done to discard unsaved changes."
        : `Finish or close ${what} before running chat actions.`;
      if (settingsBlocked && typeof this.settingsScreen?.notice === "function" && settingsView.noticeKind !== "bad") {
        this.settingsScreen.notice(detail, "bad");
      } else if (projectsBlocked && projectsView.noticeKind !== "bad") {
        this.projectNotice(detail, "bad");
      }
      vscode.window.showInformationMessage(`Solder: ${detail}`);
      return false;
    }
    let closed = false;
    if (settingsView && typeof this.settingsScreen.close === "function") { this.settingsScreen.close(); closed = true; }
    else this.settingsScreen?.cancelOpening?.();
    if (projectsView) { this.projectsView = null; closed = true; }
    if (closed) this.post();
    return true;
  }

  /** @param {string} text @param {"ok" | "bad" | ""} [kind] */
  projectNotice(text, kind = "") {
    if (!this.projectsView) return;
    Object.assign(this.projectsView, { notice: text, noticeKind: kind });
    this.post();
  }

  /** Discard any read begun before the change, keeping the visible page
   * in place while the next post refreshes it. @param {string} folder */
  projectChanged(folder) {
    const cache = this._projectPageCache;
    if (cache?.pending && projectKey(cache.view.page) === projectKey(folder)) {
      this._projectPageCache = { ...cache, pending: undefined };
      this._pageRead?.abort();
    }
  }

  /** Read one display snapshot off the extension host. Posts during a read
   * share it. A new view, changed permissions or another chat discards it.
   * Prompts and actions always read their own inputs.
   * @param {any} view @param {string[]} names @param {boolean} preview */
  projectPage(view, names, preview) {
    const folder = view.page;
    const folders = preview ? [] : this.tools.skillPaths(solderSettings().get("skillsFolders", []));
    const scope = () => JSON.stringify([this.chat.id, this.chat.project, this.folderOf(this.chat), this.tools.roots()]);
    const key = JSON.stringify([folder, preview, names, folders, scope()]);
    if (this.projects.has(folder) === preview) { view.page = ""; return null; }
    if (this._projectPageCache?.key !== key || this._projectPageCache.view !== view) {
      this._projectPageCache = { key, view, project: null };
    }
    const cache = this._projectPageCache;
    if (!cache.pending) {
      const active = () => cache === this._projectPageCache && view === this.projectsView && view.page === folder
        && preview !== this.projects.has(folder) && key === JSON.stringify([folder, preview, names, folders, scope()]);
      this._pageRead?.abort();
      this._pageRead = new AbortController();
      const reader = this._projectReader ??= new WorkerSlot();
      cache.pending = reader.run("projectPage", { folder, names, folders }, { signal: this._pageRead.signal }).then(project => {
        if (!active()) return;
        if (!project) {
          view.page = "";
          view.notice = "Could not read this project. Check its folder and try again.";
          view.noticeKind = "bad";
        } else {
          if (!preview) this.projectNames.set(projectKey(folder), { name: project.name, missing: false, at: Date.now() });
          if (JSON.stringify(cache.project) === JSON.stringify(project)) return;
          cache.project = project;
        }
        this.post();
      }, () => {
        if (!active()) return;
        view.page = "";
        this.projectNotice("Could not load the project. Open it again to retry.", "bad");
      }).finally(() => { cache.pending = undefined; });
    }
    return cache.project;
  }

  /**
   * What the Projects screen shows: your projects with their chats (whichever window they were started in), this
   * window's other chats, projects found in this window that you haven't taken on, and the open project's page.
   */
  projectsState() {
    const view = this.projectsView;
    if (!view) return null;
    const names = this.ruleNames();
    const every = this.store.all();
    const mine = this.projects.paths().map((folder) => {
      const name = this.projectName(folder);
      const key = projectKey(folder);
      const missing = !!this.projectNames.get(key)?.missing;
      const chats = every.filter((chat) => !chat.archived && chat.project && projectKey(chat.project) === key);
      return { path: folder, key, name, missing, here: !!this.tools.rootOf(folder),
        chats: chats.slice(0, 200).map(({ id, title, updated, pinned, archived }) => ({ id, title, updated, pinned: !!pinned, archived: !!archived, project: key })) };
    });
    const other = this.store.list().filter((chat) => !chat.archived && !(chat.project && this.projects.has(chat.project)))
      .slice(0, 200).map(({ id, title, updated, pinned, archived }) => ({ id, title, updated, pinned: !!pinned, archived: !!archived, project: "" }));
    // Projects in this window that aren't yours yet (a folder someone shared, opened here): offered, never just used.
    const found = this.foundProjects().filter((item) => !this.projects.has(item.path));
    const preview = !!view.preview;
    const project = view.page ? this.projectPage(view, names, preview) : null;
    let page = null;
    if (project && preview) {
      // Not yours yet: what it holds, to read. Nothing of it is used, and nothing can be changed from here.
      page = { path: project.path, name: project.name, preview: true, here: !!this.tools.rootOf(project.path), ruleName: names[0] || "AGENTS.md",
        rules: project.rules, skillsLocked: policy.locked("skillsFolders"), yours: [], chats: [],
        skills: project.skills.map((skill) => ({ name: skill.name, when: skill.when, text: skill.text, cut: skill.cut, on: true, everywhere: true, problem: skill.problem || "" })),
        switched: Object.keys(project.switches).length };
    } else if (project) {
      const org = this.tools.skillPaths(policy.orgSkills());
      const yours = this.skillSwitches(project.path, project.yours, project.switches, org);
      page = { path: project.path, name: project.name, here: !!this.tools.rootOf(project.path), ruleName: names[0] || "AGENTS.md",
        rules: project.rules, skillsLocked: policy.locked("skillsFolders"),
        skills: this.skillSwitches(project.path, project.skills, project.switches, org).map(({ skill, on, everywhere }) => ({ name: skill.name, when: skill.when, text: skill.text, cut: skill.cut, on, everywhere,
          problem: skill.problem || (yours.some((item) => item.skill.name.toLowerCase() === skill.name.toLowerCase()) ? "You have a skill of your own with this name, and that one is used." : "") })),
        // Your own skills and your organization's: each can be on or off in this project alone.
        yours: yours.map(({ skill, on, everywhere, org }) => ({ name: skill.name, when: skill.when, problem: skill.problem, on, everywhere, org })),
        chats: (mine.find((item) => projectKey(item.path) === projectKey(project.path))?.chats || []) };
    }
    return { projects: mine, other, found, page, skillForm: !!view.skillForm, notice: !page && view.page ? "Loading project…" : view.notice || "", noticeKind: view.noticeKind || "",
      current: this.chat.id };
  }

  /**
   * Project folders in this window, whether yours or not: each workspace folder (or a project above it), the folders
   * directly inside each (where a shared project gets unzipped), and the one the chat works in. Looked for at most
   * every ten seconds: on a network drive each look is slow, and the screen redraws often.
   * @returns {{path: string, name: string}[]}
   */
  foundProjects() {
    // What the last look found, at once; a new look when that's old (or was thrown away), in the background: the
    // screen opens without waiting for it, and is drawn again if the look finds something else. (Done all at once,
    // as it was, a workspace on a network drive froze the screen for seconds each time it opened.)
    const fresh = this.foundCache && Date.now() - this.foundCache.at < 60_000;
    if (!fresh && !this.foundScan) {
      const folders = [...this.tools.roots()];
      const own = this.chatFolderPath(this.chat);
      if (own) folders.push(own);
      const before = JSON.stringify(this.foundCache?.items || this.foundLast);
      this.foundScan = findProjects(folders).then((items) => {
        this.foundCache = { at: Date.now(), items };
        this.foundLast = items;
        this.foundScan = null;
        if (this.projectsView && JSON.stringify(items) !== before) this.post();
      }, () => { this.foundCache = { at: Date.now(), items: [] }; this.foundScan = null; });
    }
    return this.foundCache?.items || this.foundLast;
  }

  /**
   * New project (or one that's there already): pick its folder. A folder that's a project already was set up by
   * someone, so it's asked about first: its rules and skills are instructions the model will follow.
   * @param {string} [given] the folder, for the checks and for a project found in this window
   */
  async addProject(given) {
    let folder = given;
    if (!folder) {
      const start = this.tools.root();
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
        openLabel: "Use as a project", title: "Solder: the project's folder", ...(start ? { defaultUri: vscode.Uri.file(start) } : {}) });
      folder = picked?.[0]?.fsPath;
    }
    if (!folder) return;
    const theirs = !this.projects.has(folder) && readProject(folder, this.ruleNames());
    if (theirs) {
      const switched = Object.keys(theirs.switches).length;
      const brings = [theirs?.rules.length ? "rules" : "", theirs?.skills.length ? `${theirs.skills.length} skill${theirs.skills.length === 1 ? "" : "s"}` : "",
        switched ? `switches for ${switched} skill${switched === 1 ? "" : "s"} (on or off in its chats)` : ""].filter(Boolean)
        .reduce((text, part, index, all) => text + (index ? (index === all.length - 1 ? " and " : ", ") : "") + part, "");
      const READ = "Read it first";
      const pick = await vscode.window.showWarningMessage(`Use the project "${theirs?.name ?? path.basename(folder)}"?`, { modal: true,
        detail: `This folder is already set up as a Solder project${brings ? `, with ${brings}` : ""}. A project's rules and skills are instructions the model follows in its chats: use it only if you trust where it came from. You can read them on its page first.` },
      "Use project", READ);
      if (pick === READ) { this.previewProject(folder, !given); return; }
      if (pick !== "Use project") return;
    }
    try {
      const made = createProject(folder);
      this.projects.add(made.path, made.id);
      this.foundCache = null;
      this.projectNames.clear();
      this.openProjects(made.path);
    } catch (error) {
      vscode.window.showWarningMessage(`Solder: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** @param {string} folder @param {string} name */
  renameProjectTo(folder, name) {
    if (!this.projects.has(folder)) return;
    try { renameProject(folder, name); this.projectNames.clear(); this.projectChanged(folder); this.projectNotice("Saved.", "ok"); }
    catch (error) { this.projectNotice(error instanceof Error ? error.message : String(error), "bad"); }
  }

  /** Off your list, after asking: the folder, its rules and its skills stay as they are. @param {string} folder */
  async removeProject(folder) {
    if (!this.projects.has(folder)) return;
    const name = projectLabel(folder) ?? path.basename(folder);
    const pick = await vscode.window.showWarningMessage(`Remove "${name}" from your projects?`, { modal: true,
      detail: "Only Solder's list changes: the folder, its rules and its skills stay as they are, and its chats move to Other chats." }, "Remove");
    if (pick !== "Remove") return;
    try { this.projects.remove(folder); }
    catch { vscode.window.showWarningMessage("Couldn't save the project removal. The project may still be available in other windows or after reopening Solder."); }
    this.foundCache = null;
    this.projectNames.delete(projectKey(folder));
    if (this.projectsView) this.projectsView.page = "";
    this.useChat(this.chat);
    this.post();
  }

  /**
   * Compute `chat.folder` for a folder already inside this window's workspace: relative to the main workspace folder
   * when inside it (and not a chat homed elsewhere), otherwise its full path. @param {string} full @param {any} chat
   */
  relativeOrFull(full, chat) {
    const root = this.tools.root();
    if (!full || !root) return full ? path.resolve(full) : "";
    const resolved = path.resolve(full);
    const relative = path.relative(root, resolved);
    const home = String(chat?.home || "");
    const elsewhere = home && path.isAbsolute(home) && projectKey(home) !== projectKey(root);
    return elsewhere || relative.startsWith("..") || path.isAbsolute(relative) ? resolved : relative.split(path.sep).join("/");
  }

  /**
   * Remember a project chat being launched or opened right before VS Code reloads the window or restarts the extension
   * host (opening a folder in an empty window, opening in a new window, or adding a second root to a single-folder
   * workspace). @param {{kind: "newProject" | "open", folder: string, id?: string}} entry
   */
  /** Read all non-expired pending project-chat handoffs from globalState (supports legacy single-object format). */
  _pendingChats() {
    const raw = /** @type {any} */ (this.context.globalState?.get(PENDING_CHAT_KEY));
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === "object" && typeof raw.folder === "string" ? [raw] : []);
    const now = Date.now();
    return list.filter((e) => e && typeof e === "object" && typeof e.folder === "string" && Number.isFinite(e.at) && now - e.at <= PENDING_CHAT_TTL_MS);
  }

  async savePendingChat(entry) {
    try {
      const folder = path.resolve(entry.folder);
      const reqId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const key = projectKey(folder);
      // Keep concurrent launches for other folders intact; replace only stale entry for the same folder.
      const kept = this._pendingChats().filter((e) => projectKey(e.folder) !== key).slice(-15);
      kept.push({ ...entry, folder, reqId, at: Date.now() });
      await this.context.globalState?.update(PENDING_CHAT_KEY, kept);
      return reqId;
    } catch { return ""; /* best effort */ }
  }

  async clearPendingChat(/** @type {string} */ reqId = "") {
    try {
      if (!reqId) { await this.context.globalState?.update(PENDING_CHAT_KEY, undefined); return; }
      const kept = this._pendingChats().filter((e) => e.reqId !== reqId);
      await this.context.globalState?.update(PENDING_CHAT_KEY, kept.length ? kept : undefined);
    } catch { /* best effort */ }
  }

  /**
   * Resume a pending project chat after a workspace reload or extension host restart, when this window now contains
   * the project's folder. Keyed per destination folder + request ID so concurrent launches never overwrite each other.
   */
  consumePendingChat() {
    const raw = this.context.globalState?.get(PENDING_CHAT_KEY);
    if (!raw) return false;
    const all = this._pendingChats();
    if (!all.length) { this.clearPendingChat(); return false; }
    // Pick the newest pending entry targeting a project folder inside this window.
    const idx = all.findLastIndex((e) => {
      const full = path.resolve(e.folder);
      return this.projects.has(full) && !!this.tools.rootOf(full);
    });
    if (idx < 0) return false;
    const pending = all[idx];
    const full = path.resolve(pending.folder);
    const remaining = all.filter((_, i) => i !== idx);
    this.context.globalState?.update(PENDING_CHAT_KEY, remaining.length ? remaining : undefined).catch(() => {});
    if (pending.kind === "open" && typeof pending.id === "string") {
      const loaded = this.store.load(pending.id);
      if (loaded) {
        this.chat = loaded;
        if (!this.chat.folder || !this.tools.rootOf(this.folderOf(this.chat))) this.chat.folder = this.relativeOrFull(full, this.chat);
        return true;
      }
    }
    if (pending.kind === "newProject") {
      this.chat = Engine.newChat();
      this.chat.project = full;
      this.chat.folder = this.relativeOrFull(full, this.chat);
      return true;
    }
    return false;
  }

  /**
   * A new chat in a project: it works in the project's folder. If the folder isn't in this window's workspace yet,
   * offers to open it (empty window) or add it to the workspace / open in a new window, persisting a handoff across
   * VS Code's reload or extension host restart so the new project chat opens directly afterward. @param {string} folder
   */
  async newProjectChat(folder) {
    if (!this.projects.has(folder)) return;
    const full = path.resolve(folder);
    if (!fs.existsSync(full)) {
      vscode.window.showWarningMessage(`Solder: the project folder "${full}" couldn't be found.`);
      return;
    }
    const name = this.tools.rootOf(full) ? "" : projectLabel(full) ?? path.basename(full);
    if (!this.tools.root()) {
      if (this.runs.size > 0) { vscode.window.showInformationMessage("Solder is working in another chat. Wait for it to finish, or stop it before opening another folder."); return; }
      const pick = await vscode.window.showInformationMessage(`Open "${name}" in this window to start a chat in this project?`,
        { modal: true, detail: "A project's chats work in its folder. VS Code will open the folder and launch your new chat in this project." },
        "Open folder");
      if (pick !== "Open folder") return;
      await this.savePendingChat({ kind: "newProject", folder: full });
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(full), { forceNewWindow: false });
      return;
    }
    if (!this.tools.rootOf(full)) {
      const ADD = "Add to workspace";
      const NEW_WIN = "Open in new window";
      const pick = await vscode.window.showInformationMessage(`"${name}" isn't in this window's workspace. Add it so Solder can start a chat in this project?`,
        { modal: true, detail: "Add to workspace adds it alongside your current folder (VS Code may reload the panel briefly). Open in new window opens it in its own VS Code window." },
        ADD, NEW_WIN);
      if (pick === NEW_WIN) {
        await this.savePendingChat({ kind: "newProject", folder: full });
        await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(full), { forceNewWindow: true });
        return;
      }
      if (pick !== ADD) return;
      if (this.runs.size > 0) { vscode.window.showInformationMessage("Solder is working in another chat. Wait for it to finish before adding a folder to this workspace, or open the project in a new window."); return; }
      const reqId = await this.savePendingChat({ kind: "newProject", folder: full });
      const count = vscode.workspace.workspaceFolders?.length ?? 0;
      // Watched for, not waited on as an event: in a single-folder window VS Code restarts the extension host here,
      // and consumePendingChat() picks up the new project chat once the panel restarts.
      const asked = vscode.workspace.updateWorkspaceFolders(count, 0, { uri: vscode.Uri.file(full) });
      for (let waited = 0; asked && !this.tools.rootOf(full) && waited < 10_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
      if (reqId) await this.clearPendingChat(reqId);
      if (!asked || !this.tools.rootOf(full)) {
        vscode.window.showWarningMessage("Solder: VS Code didn't add that folder to the workspace. Try File → Add Folder to Workspace.");
        return;
      }
    }
    this.chat = Engine.newChat();
    this.chat.project = full;
    this.chat.folder = this.relativeOrFull(full, this.chat);
    this._resetPostedLive();
    this.errors.delete(this.chat.id);
    this.projectsView = null;
    this.useChat(this.chat);
    this.post();
  }

  /**
   * Export a project as one zip named after it, to hand to someone: its own files alone (rules, name, skills and
   * their switches), or the whole folder. Whoever gets it unzips it, opens the folder, and the Projects screen offers
   * it. Chats never go in. @param {string} folder @param {"own" | "all"} [given] for the checks @param {string} [to] for the checks
   */
  async exportProject(folder, given, to) {
    if (!this.projects.has(folder)) return null;
    const name = projectLabel(folder) ?? path.basename(folder);
    let what = given;
    if (!what) {
      const pick = await vscode.window.showQuickPick([
        { label: "The project's own files", detail: "Its rules, its name, its skills and their switches: for someone who has the code already.", what: "own" },
        { label: "The whole folder", detail: "Everything in the project's folder, the code included (not git's history or node_modules).", what: "all" },
      ], { title: `Export the project "${name}"`, placeHolder: "What goes in the zip?" });
      if (!pick) return null;
      what = /** @type {"own" | "all"} */ (pick.what);
    }
    if (what === "all" && !given) {
      const sure = await vscode.window.showWarningMessage(`Export the whole folder of "${name}"?`, { modal: true,
        detail: "Check for keys, passwords and private data before sharing. The ZIP skips Git history, node_modules, links and Solder's private storage." }, "Export");
      if (sure !== "Export") return null;
    }
    const safe = name.replace(/[\\/:*?"<>|]/g, "_").trim() || "project";
    const target = to ?? (await vscode.window.showSaveDialog({ title: "Solder: export the project", saveLabel: "Export",
      defaultUri: vscode.Uri.file(path.join(path.dirname(path.resolve(folder)), `${safe}.solder.zip`)), filters: { "Zip file": ["zip"] } }))?.fsPath;
    if (!target) return null;
    try {
      const done = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Solder: exporting "${name}"`, cancellable: true }, async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        const storage = this.context.globalStorageUri.fsPath;
        const scratch = this.tools.scratchRoot?.();
        const guard = await exportGuard(folder, target, storage, {
          ...(this.context.storageUri ? { workspace: this.context.storageUri.fsPath } : {}),
          ...(scratch && scratch !== path.join(storage, "scratch") ? { scratch } : {}),
          ...(this.brainService?.brainFolder ? { brain: this.brainService.brainFolder } : {}),
        });
        const listed = await exportEntries(folder, what, this.ruleNames(), { limit: 20_000, signal: controller.signal, exclude: guard.exclude });
        if (listed.tooMany) throw new Error("This folder exceeds the limit of 20,000 files. Export the project's own files or choose a smaller project.");
        // Never the zip itself (or one being written), should it be saved inside the folder: writeZip leaves those
        // out by their exact names (a file beside it whose name starts the same, such as its checksum, goes in).
        return writeZip(target, listed.entries, { guard, signal: controller.signal, onEntry: (at, of) => { if (at % 50 === 0 || at === of) progress.report({ message: `${at.toLocaleString("en-US")} of ${of.toLocaleString("en-US")} files` }); } });
      });
      this.projectNotice(`Exported ${done.files.toLocaleString("en-US")} file${done.files === 1 ? "" : "s"} to ${path.basename(target)}.` +
        (done.skipped.length ? ` Left out ${done.skipped.length} linked or unreadable ${done.skipped.length === 1 ? "item" : "items"}.` : ""), "ok");
      if (!to) vscode.window.showInformationMessage(`Solder: exported "${name}" to ${target}.`, "Show in file explorer")
        .then((pick) => { if (pick) vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(target)); });
      return done;
    } catch (error) {
      this.projectNotice(`Not exported: ${error instanceof Error ? error.message : String(error)}`, "bad");
      return null;
    }
  }

  /** The project's rules file: made if it has none (never written over), and opened to read or write. @param {string} folder */
  /** @param {string} folder @param {string} [name] the rules file whose Edit was clicked (one of the instruction file names) */
  async openProjectRules(folder, name = "") {
    if (!this.projects.has(folder)) return;
    const view = this.projectsView;
    const problem = await this.openInstructions(path.resolve(folder), name);
    this.projectChanged(folder);
    if (view !== this.projectsView || view?.page !== folder) return;
    if (problem) this.projectNotice(problem, "bad"); else this.post();
  }

  /** A new skill in the project's own skills folder. @param {string} folder @param {string} name @param {string} when */
  async createProjectSkill(folder, name, when) {
    if (!this.projects.has(folder) || !this.projectsView) return;
    if (policy.locked("skillsFolders")) { this.projectNotice("Your organization sets the skills, so a project can't add its own.", "bad"); return; }
    // The project's own skills folder: one that's a link leading out of the project isn't written to.
    const into = ownSkillsFolder(path.resolve(folder));
    if (!into) { this.projectNotice("This project's skills folder leads outside the project, so Solder won't add skills there.", "bad"); return; }
    const view = this.projectsView;
    const made = await this.createSkill(name, when, into);
    this.projectChanged(folder);
    if (view !== this.projectsView || view.page !== folder) return;
    if ("problem" in made) { this.projectNotice(made.problem, "bad"); return; }
    Object.assign(view, { skillForm: false, notice: "", noticeKind: "" });
    this.post();
  }

  /** One of the project's skills: opened in the editor, or deleted (to the recycle bin, after asking). */
  async projectSkill(/** @type {string} */ folder, /** @type {string} */ name, /** @type {"open" | "delete"} */ what) {
    const skill = this.projects.has(folder) ? readProject(folder, [])?.skills.find((item) => item.name === name) : null;
    if (!skill) return;
    if (what === "open") { await vscode.window.showTextDocument(vscode.Uri.file(skill.path), { preview: false }); return; }
    const pick = await vscode.window.showWarningMessage(`Delete the project's skill ${skill.name}?`, { modal: true, detail: `${skill.path} goes to the recycle bin.` }, "Delete");
    if (pick !== "Delete") return;
    if (!(await recycleSkill(skill.path))) return;
    this.projectChanged(folder);
    this.post();
  }

  // -------------------------------------------------------------- attachments --

  /** What's attached to the open chat's next message. Each chat has its own: nothing follows you into another chat. @returns {any[]} */
  get attachments() {
    const id = this.chat?.id ?? "";
    let mine = this.drafts.get(id);
    if (!mine) this.drafts.set(id, mine = []);
    return mine;
  }

  set attachments(list) {
    const id = this.chat?.id ?? "";
    if (list.length) this.drafts.set(id, list); else this.drafts.delete(id);
  }

  /**
   * The files a chat may read without asking because you attached them: those sent with its messages by their path
   * (too long to send whole). One only picked, or taken off again before sending, gives nothing. @param {any} chat @returns {Set<string>}
   */
  attachedPaths(chat) {
    const paths = new Set();
    for (const message of chat?.messages || []) {
      if (message.role !== "user" || !Array.isArray(message.meta?.attachments)) continue;
      for (const a of message.meta.attachments) if (a && a.kind === "path" && typeof a.full === "string") paths.add(a.full.toLowerCase());
    }
    return paths;
  }

  /**
   * Text pasted into the box that's long enough to be in the way there: it goes above the box as a chip, and with
   * your next message. @param {string} text
   */
  attachPaste(text) {
    const clean = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (!clean.trim()) return;
    if (clean.length > MAX_PASTE_CHARS) { vscode.window.showInformationMessage("That's too much to paste into a chat. Save it as a file and attach that: Solder then reads the parts it needs."); return; }
    if (this.attachments.length >= MAX_ATTACHMENTS) { vscode.window.showInformationMessage(`Up to ${MAX_ATTACHMENTS} things can go with one message.`); return; }
    this.attachments.push({ id: attachmentId(), kind: "paste", name: "Pasted", lines: clean.split("\n").length, text: clean });
    this.post();
  }

  /** Where pasted and attached images are kept (see images.js): Solder's own storage, shared by every window. */
  imagesFolder() {
    return path.join(this.context.globalStorageUri.fsPath, "images");
  }

  /** Whether the open chat's model is an Assist model, which reads text only (no images). */
  /** @param {any} [chat] */
  onAssistModel(chat = this.chat) {
    const settings = this.settings();
    const model = (settings.modelLocked ? settings.model : chat?.model || settings.model) || "";
    return !!model && laneOf(model, settings) === "assist";
  }

  /**
   * An image pasted into the box (the panel made it a PNG or JPEG, and smaller when it was big): kept in Solder's
   * storage, and a chip above the box until it goes with your next message. Not on an Assist model, which can't see it.
   * @param {string} data a data URL @param {string} [name]
   */
  attachImage(data, name = "Pasted image") {
    if (this.attachments.some(a => a.visual && a.kind === "image")) {
      vscode.window.showInformationMessage("Remove the inspection before attaching another image.");
      return;
    }
    if (this.onAssistModel()) { vscode.window.showInformationMessage(IMAGES_NEED_TOOLS); return; }
    if (this.attachments.length >= MAX_ATTACHMENTS) { vscode.window.showInformationMessage(`Up to ${MAX_ATTACHMENTS} things can go with one message.`); return; }
    const bytes = fromDataUrl(data);
    try {
      if (!bytes) throw new Error("it isn't a PNG or JPEG image");
      if (bytes.length > remainingImageBytes(this.attachments)) throw new Error("the attached images together are too large for one request");
      const kept = keepImage(this.imagesFolder(), bytes);
      if (this.attachments.some((a) => a.kind === "image" && a.file === kept.file)) return;
      this.attachments.push({ id: attachmentId(), kind: "image", name: String(name || "Pasted image").slice(0, 80), ...kept, full: path.join(this.imagesFolder(), kept.file) });
    } catch (error) {
      vscode.window.showInformationMessage(`That image can't be attached: ${/** @type {Error} */ (error).message}.`);
      return;
    }
    this.post();
  }

  /** @param {vscode.Uri[]} list */
  async attachFromExplorer(list) {
    if (list.length) await this.attachFiles(list, undefined, true);
  }

  /** @param {vscode.Uri[]} list */
  async explorerFiles(list) {
    /** @type {Map<string, number>} */
    const sizes = new Map();
    const kept = new Array(list.length);
    let cursor = 0;
    const workers = Math.min(6, list.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < list.length) {
        const i = cursor++;
        const u = list[i];
        if (!u?.fsPath) continue;
        try {
          const st = await fs.promises.stat(u.fsPath);
          if (st.isFile()) { kept[i] = u; sizes.set(u.fsPath, st.size); }
        } catch { /* skip missing or unreadable entries */ }
      }
    }));
    return { files: kept.filter(Boolean), sizes };
  }

  /**
   * Attach text files (the paperclip): each is read now. One of a size to send goes whole, after your message; a longer
   * one goes by its path, for the model to read the parts it needs (without asking: you attached it). Word, Excel and
   * PowerPoint files go as their text, as read_file reads them. @param {vscode.Uri[]} [given] for the checks
   * @param {Map<string, number>} [prefetchedSizes]
   * @param {boolean} [fromExplorer]
   */
  async attachFiles(given, prefetchedSizes, fromExplorer = false) {
    // Reserve this draft before even the first Explorer stat, focus or pending Settings save.
    const chat = this.chat;
    const into = this.attachments;
    const picking = this.picking ??= /** @type {Map<any[], number>} */ (new Map());
    picking.set(into, (picking.get(into) || 0) + 1);
    try {
      if (fromExplorer && given) {
        const { files, sizes } = await this.explorerFiles(given);
        if (!this.currentPicker(chat, into)) return;
        if (!files.length) { vscode.window.showInformationMessage("No readable files to attach."); return; }
        given = files;
        prefetchedSizes = sizes;
        if (chat === this.chat) await vscode.commands.executeCommand("solder.chat.focus");
      }
      if (chat === this.chat && !(await this.showChat())) return;
      if (!this.currentPicker(chat, into)) return;
      await this.pickAttachments(into, given, { chat, sizes: prefetchedSizes });
      if (fromExplorer && chat === this.chat && this.drafts.get(chat.id) === into) this.focusInput();
    } finally {
      const remaining = (picking.get(into) || 1) - 1;
      if (remaining) picking.set(into, remaining);
      else {
        picking.delete(into);
        if (!into.length && this.drafts.get(chat.id) === into) this.drafts.delete(chat.id);
      }
      if (this.store?.removed?.has(chat.id)) {
        into.length = 0;
        this.drafts.delete(chat.id);
      } else if (chat !== this.chat) this.trackDraft(chat);
      this.post();
    }
  }

  /** A Send or draft replacement ends this pick. Removing a chip does not.
   * @param {any} chat @param {any[]} into */
  currentPicker(chat, into) {
    if (this.store?.removed?.has(chat.id)) return false;
    if (this.drafts.get(chat.id) === into) return true;
    vscode.window.showInformationMessage("The draft changed. Attach any remaining files again.");
    return false;
  }

  /** @param {any[]} into @param {vscode.Uri[]} [given] @param {{chat?: any, sizes?: Map<string, number>}} [opts] */
  async pickAttachments(into, given, opts = {}) {
    const chat = opts.chat || this.chat;
    const prefetchedSizes = opts.sizes instanceof Map ? opts.sizes : null;
    let picked = given;
    if (!picked) {
      const start = (await this.chatFolderPathAsync(chat)) || this.tools.root();
      picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: true,
        openLabel: "Attach", title: "Solder: attach files", ...(start ? { defaultUri: vscode.Uri.file(start) } : {}) });
    }
    const list = Array.isArray(picked) ? picked : [];
    if (!list.length) return;
    /** @type {string[]} */
    const refused = [];
    const WAVE = 6;
    /** Read one candidate off the UI thread, reusing Explorer's stat size when present. @param {string} full @param {boolean} isImg @param {boolean} reservedNow */
    const loadOne = async (full, isImg, reservedNow) => {
      if (isImg) {
        try {
          const size = prefetchedSizes?.has(full) ? /** @type {number} */ (prefetchedSizes.get(full)) : (await fs.promises.stat(full)).size;
          if (size > MAX_IMAGE_BYTES) throw new Error(`it's bigger than ${MAX_IMAGE_BYTES / 1_000_000} MB (paste a screenshot or resize it first)`);
          if (!reservedNow && size > remainingImageBytes(into)) throw new Error("the attached images together are too large for one request");
          const data = await fs.promises.readFile(full);
          if (data.length !== size) throw new Error("the image changed while it was being read");
          return { kind: "image", size, data };
        } catch (error) {
          return { kind: "image", error: /** @type {Error} */ (error) };
        }
      }
      try {
        const size = prefetchedSizes?.has(full) ? /** @type {number} */ (prefetchedSizes.get(full)) : (await fs.promises.stat(full)).size;
        if (size > MAX_ATTACH_BYTES) return { kind: "file", tooBig: true };
        if (isOffice(full)) {
          const text = await documentText(full);
          return { kind: "file", text };
        }
        const buf = await fs.promises.readFile(full);
        if (buf.length > MAX_ATTACH_BYTES) return { kind: "file", tooBig: true };
        return { kind: "file", text: decodeText(buf) };
      } catch {
        return { kind: "file", text: null };
      }
    };
    let stop = false;
    for (let offset = 0; offset < list.length && !stop; offset += WAVE) {
      if (!this.currentPicker(chat, into)) return;
      const batch = list.slice(offset, offset + WAVE);
      const hasReserved = into.some((a) => this.reservedImages?.has(a));
      const hasVisual = into.some((a) => a.visual && a.kind === "image");
      const batchHasImage = batch.some((uri) => IMAGE_FILE.test(path.basename(uri.fsPath)));
      const assistNow = batchHasImage ? this.onAssistModel(chat) : false;
      const seenInWave = new Set();
      const loaded = await Promise.all(batch.map(async (uri) => {
        const full = uri.fsPath;
        const name = path.basename(full);
        const key = full.toLowerCase();
        const isImg = IMAGE_FILE.test(name);
        const reservedNow = isImg && hasReserved;
        if (!reservedNow && into.length >= MAX_ATTACHMENTS) return null;
        if (into.some((a) => !this.reservedImages?.has(a) && a.full && a.full.toLowerCase() === key)) return null;
        if (!isImg && seenInWave.has(key)) return null;
        seenInWave.add(key);
        if (isImg && (hasVisual || assistNow)) return null;
        return loadOne(full, isImg, reservedNow);
      }));
      if (!this.currentPicker(chat, into)) return;
      for (let i = 0; i < batch.length; i++) {
        const full = batch[i].fsPath;
        const name = path.basename(full);
        const reserved = IMAGE_FILE.test(name) && into.some((a) => this.reservedImages?.has(a));
        if (!reserved && into.length >= MAX_ATTACHMENTS) { refused.push(`only ${MAX_ATTACHMENTS} things can go with one message`); stop = true; break; }
        if (into.some((a) => !this.reservedImages?.has(a) && a.full && a.full.toLowerCase() === full.toLowerCase())) continue;
        // A PNG or JPEG goes as an image, for a Tool model to see.
        if (IMAGE_FILE.test(name)) {
          if (into.some((a) => a.visual && a.kind === "image")) { refused.push("Remove the inspection before attaching another image."); continue; }
          if (this.onAssistModel(chat)) { refused.push(`${name}: ${IMAGES_NEED_TOOLS_SHORT}`); continue; }
          try {
            const res = loaded[i] || await loadOne(full, true, reserved);
            if (!this.currentPicker(chat, into)) return;
            if (res.error) throw res.error;
            const { size, data } = /** @type {{size: number, data: Buffer}} */ (res);
            const fits = size <= remainingImageBytes(into);
            if (!reserved && !fits) throw new Error("the attached images together are too large for one request");
            // An explicit pick of the same image takes ownership of that slot.
            // Rollback removes only the original provisional object.
            const slot = reserved ? into.findIndex((a) => this.reservedImages?.has(a) && a.bytes === size &&
              fromDataUrl(imageUrl(this.imagesFolder(), a.file) || "")?.equals(data)) : -1;
            if (slot < 0 && into.length >= MAX_ATTACHMENTS) throw new Error(`only ${MAX_ATTACHMENTS} things can go with one message`);
            if (slot < 0 && !fits) throw new Error("the attached images together are too large for one request");
            const kept = keepImage(this.imagesFolder(), data);
            if (slot >= 0) {
              into[slot] = { ...into[slot], id: attachmentId(), name, ...kept };
              continue;
            }
            if (into.some((a) => a.kind === "image" && a.file === kept.file)) continue;
            into.push({ id: attachmentId(), kind: "image", name, ...kept, full: path.join(this.imagesFolder(), kept.file) });
          } catch (error) { refused.push(`${name}: ${/** @type {Error} */ (error).message}`); }
          continue;
        }
        const res = loaded[i] || await loadOne(full, false, false);
        if (!this.currentPicker(chat, into)) return;
        if (res.tooBig) { refused.push(`${name} is too big`); continue; }
        let text = res.text;
        if (text === null || text === undefined || text.includes("\uFFFD")) { refused.push(`${name} isn't a text file Solder can read`); continue; }
        // An Edit or another picker can settle while reading.
        if (into.some((a) => a.full && a.full.toLowerCase() === full.toLowerCase())) continue;
        if (into.length >= MAX_ATTACHMENTS) { refused.push(`only ${MAX_ATTACHMENTS} things can go with one message`); stop = true; break; }
        text = withoutSignatures(text.replace(/\r\n?/g, "\n")).replace(/\s+$/, "");
        const lines = text.split("\n").length;
        // One too long to send whole goes by its path. It's read without asking once it's sent, not before.
        if (text.length <= this.inlineLimit()) into.push({ id: attachmentId(), kind: "file", name, lines, text, full });
        else into.push({ id: attachmentId(), kind: "path", name, lines, full });
      }
    }
    if (refused.length) vscode.window.showInformationMessage(`Not attached: ${refused.join("; ")}.`);
  }

  /** @param {string} id */
  removeAttachment(id) {
    if (this.preview.visual?.grant?.id === id) this.preview.visual.revoke();
    const list = this.attachments;
    const index = list.findIndex((a) => a.id === id);
    if (index >= 0) list.splice(index, 1);
    if (!list.length && !this.picking?.has(list)) this.drafts.delete(this.chat.id);
    this.post();
  }

  /** A chip clicked: what it holds, in an editor tab to look at (a file by its path opens as itself). @param {string} id */
  async openAttachment(id) {
    const found = this.attachments.find((a) => a.id === id);
    if (!found) return;
    if (found.visual && found.kind === "image") { this.preview.visual?.panel?.reveal(); return; }
    if (found.kind === "image") { await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(found.full), { preview: true }); return; }
    const document = found.text === undefined ? await vscode.workspace.openTextDocument(vscode.Uri.file(found.full))
      : await vscode.workspace.openTextDocument({ content: found.text });
    await vscode.window.showTextDocument(document, { preview: true });
  }

  /** Inline character budget for attachments/pastes: wider when prompt caching is active. */
  inlineLimit() {
    return this.settings().cacheDiscount === "on" ? CACHED_INLINE_CHARS : MAX_INLINE_CHARS;
  }

  /**
   * Which of the attachments go whole with the message, in the order they were attached: as many as fit in
   * `inlineLimit()` together. The rest go by path. @param {any[]} [list] @returns {Set<any>} those that go whole
   */
  inlineAttachments(list = this.attachments) {
    const limit = this.inlineLimit();
    const whole = new Set();
    let used = 0;
    for (const a of list) {
      if (a.kind === "path" || typeof a.text !== "string") continue;
      if (used + a.text.length > limit) continue;
      used += a.text.length;
      whole.add(a);
    }
    return whole;
  }

  /** Where pastes too long to send whole are saved, to be read from: Solder's own storage. */
  pastesFolder() {
    return path.join(this.context.globalStorageUri.fsPath, "pastes");
  }

  /**
   * An attachment that doesn't fit whole becomes one sent by its path: a file is where it is; a paste is saved first
   * (named by its text, so the same paste is one file). False when it couldn't be saved: then it goes whole after all.
   * @param {any} a
   */
  sendByPath(a) {
    if (a.kind === "file" && a.full) { a.kind = "path"; delete a.text; return true; }
    try {
      const folder = this.pastesFolder();
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, crypto.createHash("sha256").update(a.text, "utf8").digest("hex").slice(0, 24) + ".txt");
      if (!fs.existsSync(file)) fs.writeFileSync(file, a.text, "utf8");
      Object.assign(a, { kind: "path", full: file, pasted: true });
      delete a.text;
      return true;
    } catch { return false; }
  }

  /** Saved pastes no chat can still need (old ones) are removed, once a session. */
  prunePastes() {
    try {
      const folder = this.pastesFolder();
      for (const name of fs.readdirSync(folder)) {
        const file = path.join(folder, name);
        if (Date.now() - fs.statSync(file).mtimeMs > PASTES_KEPT_MS) fs.rmSync(file, { force: true });
      }
    } catch { /* none yet */ }
  }

  /**
   * What's attached, as it goes to the model after your message, with each one's chip. Called as the message is sent:
   * what doesn't fit whole is turned into something read by its path here.
   */
  attachmentParts() {
    const whole = this.inlineAttachments();
    return this.attachments.map((a) => {
      const chip = attachmentLabel(a);
      // An image: a line saying so (the image itself goes with the message as an image, see send).
      if (a.kind === "image") return { block: CONTEXT.image(a.name, a.width, a.height), chip, image: true };
      if (a.kind !== "path" && !whole.has(a)) this.sendByPath(a);
      if (a.kind === "path") return { block: a.pasted ? CONTEXT.pastedPath(a.full, a.lines) : CONTEXT.attachedPath(this.tools.shown(a.full), a.lines), chip };
      const fence = fenceFor(a.text);
      if (a.kind === "terminal" || a.kind === "preview") return { block: CONTEXT.terminal(chip, a.text, fence), chip };
      return { block: a.kind === "paste" ? CONTEXT.pasted(a.lines, a.text, fence) : CONTEXT.attached(a.name, a.lines, a.text, fence), chip };
    });
  }

  /** The panel's Enable tools: read-only mode off, for good (only you, in Settings, can turn it on again). */
  async allowChanges() {
    if (!(await allowChanges())) { vscode.window.showInformationMessage(policy.error ? READ_ONLY_UNREAD : READ_ONLY_LOCKED); return; }
    this.post();
  }

  /** Where a new skill is saved: the user's own first skills folder that's there ("" when they have none, or can't add one). */
  skillsFolder() {
    if (policy.locked("skillsFolders")) return "";
    return this.tools.skillsFolders(solderSettings().own("skillsFolders", []))[0] ?? "";
  }

  /** Async counterpart of `skillsFolder` for non-blocking prompt construction. */
  async skillsFolderAsync() {
    if (policy.locked("skillsFolders")) return "";
    const own = solderSettings().own("skillsFolders", []);
    const list = this.tools.skillsFoldersAsync ? await this.tools.skillsFoldersAsync(own) : this.tools.skillsFolders(own);
    return list[0] ?? "";
  }

  /** The user's own skills folders, as the setting holds them. @returns {string[]} */
  ownSkillsFolders() {
    const own = solderSettings().own("skillsFolders", []);
    return (Array.isArray(own) ? own : []).map((/** @type {any} */ item) => String(typeof item === "string" ? item : item?.path ?? "").trim()).filter(Boolean);
  }

  /** Add a folder to the user's skills folders (once). @param {string} folder @returns {Promise<boolean>} whether it could be */
  async addSkillsFolder(folder) {
    if (policy.locked("skillsFolders")) { vscode.window.showInformationMessage("Your organization sets Solder's skills folders."); return false; }
    const own = this.ownSkillsFolders();
    if (!own.some((item) => path.resolve(item).toLowerCase() === path.resolve(folder).toLowerCase())) {
      await solderSettings().update("skillsFolders", [...own, folder], vscode.ConfigurationTarget.Global);
    }
    return true;
  }

  /** New skill, from the command palette or /skill: Settings opens at the Skills tab, with the form to fill in. */
  async newSkill() {
    if (policy.locked("skillsFolders")) { vscode.window.showInformationMessage("Your organization sets Solder's skills, so you can't add your own."); return ""; }
    await vscode.commands.executeCommand("solder.chat.focus");
    await this.settingsScreen.open("skills", { skillForm: true });
    return "";
  }

  /**
   * Make a skill from Settings' form: its name and when to use it, saved in your first skills folder (the default one,
   * made if you have none), then opened to write the instructions. A problem comes back as a sentence, nothing made.
   * @param {string} name @param {string} when @returns {Promise<{file: string} | {problem: string}>}
   */
  async createSkill(name, when, into = "") {
    if (policy.locked("skillsFolders")) return { problem: "Your organization sets the skills, so you can't add your own." };
    // `into`: a project's own skills folder (it's the project's, so it isn't added to your skills folders).
    const folder = into || this.skillsFolder() || DEFAULT_SKILLS();
    const problem = skillNameProblem(name, folder);
    if (problem) return { problem };
    const sentence = String(when || "").replace(/\s+/g, " ").trim();
    if (!sentence) return { problem: "Say when the model should use it: it's all the model sees until it reads the skill." };
    const file = path.join(folder, skillFileName(name));
    try {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(file, `When to use: ${sentence}\n\n`, { flag: "wx" });
    } catch (error) {
      return { problem: `The skill couldn't be made (${/** @type {any} */ (error)?.code || error}).` };
    }
    if (!into && !(await this.addSkillsFolder(folder))) return { problem: "Your organization sets the skills folders." };
    // Open, with the cursor where the instructions go.
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
    const end = new vscode.Position(editor.document.lineCount - 1, 0);
    editor.selection = new vscode.Selection(end, end);
    return { file };
  }

  /** Display only. Creating a skill still checks the user's current folder at the time of the action. */
  async skillsHomeAsync() {
    if (policy.locked("skillsFolders")) return DEFAULT_SKILLS();
    return (await skillsFoldersAsync(this.ownSkillsFolders()))[0] || DEFAULT_SKILLS();
  }

  /** Skills for Settings (user + organization folders only), read off the UI thread. */
  async skillsAsync() {
    // As in tools.skills(), listing each folder already checks that it exists and is readable.
    return listSkillsAsync(this.tools.skillPaths(solderSettings().get("skillsFolders", [])));
  }

  /** Delete one of the user's own skills (to the recycle bin), after asking. @param {string} name */
  async deleteSkill(name) {
    const skill = (await this.skillsAsync()).find((item) => item.name === name);
    if (!skill) return false;
    // The organization's folders as the listing has them (~ expanded, resolved), so the check can't be dodged.
    const org = (await skillsFoldersAsync(policy.orgSkills())).some((folder) => folder.toLowerCase() === path.dirname(skill.path).toLowerCase());
    if (org) { vscode.window.showInformationMessage("That skill comes from your organization."); return false; }
    const pick = await vscode.window.showWarningMessage(`Delete the skill ${skill.name}?`, { modal: true, detail: `${skill.path} goes to the recycle bin.` }, "Delete");
    if (pick !== "Delete") return false;
    return recycleSkill(skill.path);
  }

  /** The instruction files (AGENTS.md by default) at the top of each workspace folder. */
  instructions(/** @type {Map<string,string>|undefined} */ homes = undefined) {
    const roots = this.tools.roots();
    const names = plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"]));
    const found = [];
    for (const root of roots) {
      for (const name of names) {
        // The folder's own file only: a link by that name to somewhere else on the disk isn't read (see ownFile).
        if (!ownFile(path.join(root, name), root, homes?.get(root))) continue;
        try {
          const text = fs.readFileSync(path.join(root, name), "utf8").slice(0, 40_000);
          // With several folders, each is named by its folder, so the model knows which one it's for.
          if (text.trim()) found.push({ path: roots.length > 1 ? `${path.basename(root)}/${name}` : name, text });
        } catch { /* not there */ }
      }
    }
    return found;
  }

  /** Async counterpart of `instructions`, preserving exact root and instruction-name ordering with low concurrency.
   * @param {Map<string,string>} [homes] */
  async instructionsAsync(homes = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
    const roots = this.tools.roots();
    const names = plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"]));
    /** @type {{root: string, name: string}[]} */
    const jobs = [];
    for (const root of roots) for (const name of names) jobs.push({ root, name });
    if (!jobs.length) return [];
    /** @type {({path: string, text: string} | null)[]} */
    const out = new Array(jobs.length).fill(null);
    let cursor = 0;
    const workers = Math.min(4, jobs.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < jobs.length) {
        signal?.throwIfAborted();
        const i = cursor++;
        const { root, name } = jobs[i];
        const file = path.join(root, name);
        if (!(await ownFileAsync(file, root, homes?.get(root), signal))) continue;
        signal?.throwIfAborted();
        try {
          const text = (await fs.promises.readFile(file, "utf8")).slice(0, 40_000);
          if (text.trim()) out[i] = { path: roots.length > 1 ? `${path.basename(root)}/${name}` : name, text };
        } catch { /* not there */ }
      }
    }));
    return /** @type {{path: string, text: string}[]} */ (out.filter(Boolean));
  }

  /**
   * For Settings → Rules: where this workspace's instruction file goes (its main folder, under the first name in the
   * Instruction files setting) and which ones are there now.
   * @returns {{folder: string, name: string, found: string[]}} folder: "" with no folder open
   */
  instructionsStatus() {
    const roots = this.tools.roots();
    const names = plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"]));
    /** @type {string[]} */
    const found = [];
    for (const root of roots) {
      for (const name of names) if (ownFile(path.join(root, name), root)) found.push(roots.length > 1 ? `${path.basename(root)}/${name}` : name);
    }
    return { folder: roots[0] ? path.basename(roots[0]) : "", name: names[0] || "AGENTS.md", found };
  }

  /**
   * Async variant of `instructionsStatus` for Settings UI: resolves each workspace root's real path at most once and
   * checks candidate instruction files concurrently off the UI thread while preserving exact containment and order.
   * @returns {Promise<{folder: string, name: string, found: string[]}>}
   */
  async instructionsStatusAsync() {
    const roots = this.tools.roots();
    const names = plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"]));
    const perRoot = await Promise.all(roots.map(async (root) => {
      /** @type {Promise<string> | null} */
      let homePromise = null;
      const homeOf = () => (homePromise ??= realFolderPathAsync(root).then((p) => p.toLowerCase().replace(/[\\/]+$/, ""), () => ""));
      const hits = await Promise.all(names.map(async (name) => {
        const full = path.join(root, name);
        try {
          const st = await fs.promises.stat(full);
          if (!st.isFile()) return "";
          const [real, home] = await Promise.all([realFolderPathAsync(full), homeOf()]);
          if (!home || !real.toLowerCase().startsWith(home + path.sep)) return "";
          return roots.length > 1 ? `${path.basename(root)}/${name}` : name;
        } catch { return ""; }
      }));
      return hits.filter(Boolean);
    }));
    return { folder: roots[0] ? path.basename(roots[0]) : "", name: names[0] || "AGENTS.md", found: perRoot.flat() };
  }

  /**
   * Settings' Create (or Open) for the instruction file: it's a file you make yourself, so this makes it, with a few
   * lines on what to put in it, and opens it to write. One that's there is opened as it is, never overwritten.
   * @returns {Promise<string>} what to say ("" when it opened)
   */
  async openInstructions(/** @type {string} */ folder = "", /** @type {string} */ asked = "") {
    const root = folder || this.tools.roots()[0];
    if (!root) return "Open a folder first: an instruction file lives in a project's top folder.";
    const names = plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"]));
    /** @type {Promise<string> | null} */
    let homePromise = null;
    const homeOf = () => (homePromise ??= realFolderPathAsync(root).then((p) => p.toLowerCase().replace(/[\\/]+$/, ""), () => ""));
    const existing = await Promise.all(names.map(async (candidate) => {
      const full = path.join(root, candidate);
      try {
        const st = await fs.promises.stat(full);
        if (!st.isFile()) return false;
        const [real, home] = await Promise.all([realFolderPathAsync(full), homeOf()]);
        return !!home && real.toLowerCase().startsWith(home + path.sep);
      } catch { return false; }
    }));
    // The file asked for, when it's one of the instruction files and there (a project with two shows an Edit for each).
    const wanted = names.find((candidate, idx) => existing[idx] && candidate.toLowerCase() === asked.toLowerCase());
    const name = wanted || names.find((_, idx) => existing[idx]) || names[0] || "AGENTS.md";
    const file = path.join(root, name);
    try {
      await fs.promises.writeFile(file, INSTRUCTIONS_STARTER, { flag: "wx" });
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== "EEXIST") return `Solder couldn't make ${name} (${/** @type {any} */ (error)?.code || error}).`;
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)), { preview: false });
    return "";
  }

  settings(tools = this.tools) {
    const config = solderSettings();
    const lanes = { toolModels: String(config.get("toolModels", "") || ""), assistModels: (config.get("assistModels", []) || []).map(String) };
    const promptCaching = promptCachingOf(config.get("promptCaching", "auto"));
    const cacheDiscount = effectiveCacheDiscount(promptCaching, this.cacheDiscount?.state?.value ?? null);
    const compactAtDefault = cacheDiscount === "on" ? CACHED_COMPACT_AT_TOKENS : DEFAULT_COMPACT_AT_TOKENS;
    const compactAtRaw = isConfigured("compactAtTokens") ? config.get("compactAtTokens", compactAtDefault) : compactAtDefault;
    const maxRoundsDefault = 0;
    const maxRoundsRaw = isConfigured("maxRounds") ? Number(config.get("maxRounds", 0)) : 0;
    const maxRounds = Number.isFinite(maxRoundsRaw) && maxRoundsRaw > 0 ? Math.round(clamp(maxRoundsRaw, 1, 1000, 0)) : 0;
    return { model: config.get("model", ""), effort: effortOf(config.get("effort", "low")), modelLocked: policy.locked("model"), effortLocked: policy.locked("effort"),
      compactAt: clamp(compactAtRaw, 30_000, 2_000_000, compactAtDefault), maxRounds,
      // The Assist lane's own: more steps a message (its tokens aren't billed), and how much a carry-over holds.
      assistMaxRounds: Math.round(clamp(config.get("assistMaxRounds", 60), 1, 200, 60)), assistCarryTokens: Math.round(clamp(config.get("assistCarryTokens", 200_000), 20_000, 900_000, 200_000)),
      toolModels: String(config.get("toolModels", "") || ""), assistModels: (config.get("assistModels", []) || []).map(String), assistSessionBlock: String(config.get("assistSessionBlock", "") || ""),
      endpoint: String(config.get("endpoint", "") || ""), embeddingModel: String(config.get("embeddingModel", "") || ""),
      meaningFloor: Number(config.get("meaningFloor", 0) || 0),
      modelAllowed: modelAllowed(), readOnly: readOnly(), automaticMemory: automaticMemory(),
      brainFolder: brainFolder(), brainRecall: brainRecall(), brainAutoReview: brainAutoReview(), brainEmbed: brainEmbed(),
      // search's docs argument goes with the tools only when there are docs folders to search; changes only in a git repo.
      hasDocs: this.tools.docsFolders().length > 0, get hasGit() { return tools.hasGit(); },
      // A Tool model's Assist twin on offer (or best allowed Assist model when names don't pair up): writes summaries and titles free of the allowance.
      assistTwinOf: (/** @type {string} */ model) => laneOf(model, lanes) === "tool" ? this.laneTarget(model, "assist", lanes) : "",
      promptCaching, cacheDiscount };
  }

  /** Load persisted cache-discount verdict for the currently configured gateway (resetting if gateway changed). */
  _loadCacheDiscount() {
    const gw = gatewayOf(String(solderSettings().get("endpoint", "") || ""));
    const saved = /** @type {any} */ (this.context.globalState?.get(CACHE_DISCOUNT_KEY));
    return new CacheDiscount(saved && saved.gateway === gw ? saved.state : null);
  }

  /**
   * The model to switch to on `lane` ("assist" or "tool"): the current model's paired twin when on offer, else the
   * best allowed model in that lane ("" when none are available).
   * @param {string} current @param {"assist" | "tool"} lane @param {{toolModels?: string, assistModels?: string[]}} lanes
   */
  laneTarget(current, lane, lanes = this.settings()) {
    const ids = this.models.map((m) => m.id);
    const allowed = modelAllowed();
    const pick = allowed ? ids.filter(allowed) : ids;
    const twin = lane === "assist" ? assistTwin(current, lanes, pick) : toolTwin(current, lanes, pick);
    return twin || bestModel(pick.filter((id) => laneOf(id, lanes) === lane));
  }

  /**
   * When the Tool models' allowance runs out: the chat's model's Assist twin to switch to (it doesn't use the
   * allowance), if it's on offer and the model isn't locked by policy. null otherwise.
   * @param {any} event the error event @returns {{model: string, name: string} | null}
   */
  switchOffer(event) {
    if (!event.exhausted) return null;
    const settings = this.settings();
    if (settings.modelLocked) return null;
    const chat = this.chatById(event.chat);
    const current = String(chat?.model || settings.model || "");
    if (laneOf(current, settings) !== "tool") return null;
    const twin = this.laneTarget(current, "assist", settings);
    return twin ? { model: twin, name: this.models.find((m) => m.id === twin)?.name || twin } : null;
  }

  /** Invalidate outstanding Brain work/replay and redraw chips without rewriting chat. */
  memoryChanged() {
    this.brainService?.reset();
    this._itemsGen++;
    const view = this.settingsScreen?.view;
    if (view) {
      view.policyError = policy.error;
      if (view.saved === "automaticMemory") view.saved = "";
      view.automaticMemory = automaticMemory() ? "on" : "off";
      view.brainFolder = brainFolder();
      view.brainRecall = brainRecall() ? "on" : "off";
      view.brainAutoReview = brainAutoReview() ? "on" : "off";
      view.brainEmbed = brainEmbed() ? "on" : "off";
      view.locked.automaticMemory = !!policy.error || policy.locked("automaticMemory");
    }
    this.post();
  }

  /** Flash a brief activity status on the header Brain button. @param {string} label */
  flashBrain(label) {
    if (this.view && label) void this.tryPost(this.view, { type: "brainFlash", label });
  }

  /** The organisation's policy changed: the client, the models, the docs folders and what's shown follow it. */
  async policyChanged() {
    this.memoryChanged();
    this.preview.visual?.revoke();
    this.resetClient();
    this.tools.refreshDocs();
    await this.refreshModels();
    await this.settingsScreen.refreshPolicy?.();
    this.post();
  }

  /** @type {GatewayClient | null} */
  _client = null;
  resetClient() {
    this.resetTests();
    this.resetRuns();
    this.subagents?.threads?.clear();
    this.brainService?.reset();
    this.listedClient = null;
    this._client = null;
  }
  client() {
    // Fail closed: while the organisation's policy can't be read, nothing is sent (a client made before included).
    policy.gate();
    if (!this._client) {
      const endpoint = solderSettings().get("endpoint", "");
      // The key that's loaded is one gateway's: an address changed since (the key not yet loaded again) is sent none.
      /** @type {GatewayClient} */
      const client = new GatewayClient({ endpoint, apiKey: this._keyGateway && this._keyGateway === gatewayOf(endpoint) ? this._key ?? "" : "",
        checkRoute: () => {
          policy.gate();
          if (this._client !== client || solderSettings().get("endpoint", "") !== endpoint) throw new Error(TEXTS.targetChanged);
        } });
      this._client = client;
    }
    return this._client;
  }

  /** @type {string | undefined} */
  _key = undefined;
  /** The gateway `_key` was loaded for. */
  _keyGateway = "";
  async loadKey() {
    const endpoint = String(solderSettings().get("endpoint", "") || "");
    const key = await this.savedKey.get(endpoint);
    const gateway = gatewayOf(endpoint);
    // Refreshing an unchanged model list should not interrupt a live client.
    if (this._key !== key || this._keyGateway !== gateway) this.resetClient();
    this._key = key;
    this._keyGateway = gateway;
  }

  /**
   * Lists the gateway's models again. Each listing may take a while (a gateway that drops traffic, up to a minute):
   * only the newest one's answer is used, so a slow answer for an address since changed can't replace it, and an
   * older one waits for the newest before it returns.
   * @returns {Promise<void>}
   */
  refreshModels() {
    this.listedClient = null;
    const listing = this._listModels(++this._modelsRun);
    this._modelsListing = listing;
    return listing;
  }

  /** @param {number} run @returns {Promise<void>} */
  async _listModels(run) {
    const latest = () => run === this._modelsRun;
    this.modelsProblem = "";
    try {
      await this.loadKey();
      if (!latest()) return this._modelsListing;
      const config = solderSettings();
      // No gateway, or no key for one that needs it: that's setup to do, not a connection problem (a 401).
      if (!config.get("endpoint", "") || await this.setup.needed()) { if (!latest()) return this._modelsListing; this.models = []; this.modelsProblem = "setup"; this.post(); return; }
      const client = this.client();
      const support = new Map();
      let ids = await client.models(undefined, (id, record) => {
        support.set(id, imageSupport(record, support.get(id)));
      });
      if (!latest()) return this._modelsListing;
      const filter = config.get("modelFilter", "");
      if (filter) {
        try { const pattern = new RegExp(filter, "i"); ids = ids.filter((id) => pattern.test(id)); }
        catch {
          // Your own filter that won't read is shown in Settings; your organization's offers nothing (it fails closed).
          if (policy.locked("modelFilter")) { this.models = []; this.modelsProblem = MODEL_FILTER_BROKEN; this.post(); return; }
        }
      }
      /** @type {Record<string, string>} */
      const names = config.get("modelNames", {});
      this.listedClient = client;
      this.models = ids.map((id) => ({ id, name: names[id] || id, vision: support.get(id), route: routeKey(client.endpoint, id) }));
    } catch (error) {
      if (!latest()) return this._modelsListing;
      this.models = [];
      this.modelsProblem = error instanceof GatewayError ? error.message : "Couldn't list the models.";
    }
    this.settingsScreen.syncModels();
    this.post();
  }

  /** How many model listings have started: a listing's answer is used only while it's the newest. */
  _modelsRun = 0;
  /** The newest listing. @type {Promise<void>} */
  _modelsListing = Promise.resolve();

  // ------------------------------------------------------------- engine events --

  /** @param {any} event @param {any} [run] */
  onEvent(event, run = null) {
    this.log.event(event);
    const chatId = run?.id || event.chat || "";
    const active = run || this.runs.get(chatId) || null;
    if (!active) {
      if (event.type === "done" && event.limit && chatId) {
        this.errors.set(chatId, { message: `Paused after ${event.limit} steps, the limit for one message. The work so far is saved.`, resumable: true, paused: true });
      }
      this.post();
      return;
    }
    if (run && this.runs.get(run.id) && this.runs.get(run.id) !== run) return;
    const isViewed = this.chat?.id === active.id;
    const interactive = active.interactive !== false;
    const title = active.chat?.title || (isViewed ? this.chat.title : "another chat");
    const clearWait = () => { active.statusUntil = 0; active.statusKind = ""; };
    const drafting = (/** @type {string} */ s) => String(s || "").endsWith(" so far");
    const setStatus = (/** @type {string} */ text) => {
      if (active.status !== text && !(drafting(active.status) && drafting(text))) active.statusStartedAt = Date.now();
      active.status = text;
    };
    // A failed automatic summary's notice isn't replaced at once by the thinking that follows it, or the first words.
    const noticeUp = active.status === COMPACT_FAILED_STATUS && Date.now() < (active.noticeUntil || 0);
    switch (event.type) {
      case "delta":
        active.live += event.text;
        active.finishing = false;
        if (!noticeUp) setStatus("");
        clearWait();
        if (isViewed) this.postLive();
        return;
      case "thinking":
        this._resetRunLive(active);
        clearWait();
        active.finishing = false;
        active.running = "";
        active.runningSince = 0;
        active.runningRepeat = false;
        active.queuedCommand = "";
        active.steps?.clear();
        if (noticeUp) break;
        setStatus(event.assistKind === "carry_over" ? "Carrying chat into a new Assist session…"
          : event.assistKind === "fresh" ? "Starting an Assist session…" : "Thinking…");
        break;
      case "assist":
        if (event.kind === "ended") { clearWait(); active.finishing = false; setStatus("Assist session expired; carrying chat over…"); break; }
        return;
      case "reply": return;
      case "ran":
      case "step-done": {
        if (!event.id || event.name === "delegate" || event.name === "run" || event.name === "run_tests") return;
        const steps = active.steps ??= new Map();
        if (event.uncertain) {
          // Never delete step state back to hollow "waiting"; keep it settled/held until budget resolves.
          steps.set(event.id, { status: "held", ms: typeof event.ms === "number" ? event.ms : null });
        } else {
          const runOutcome = event.failed ? inactiveStep(String(event.summary || ""), String(event.output || "")) : undefined;
          steps.set(event.id, {
            status: "done",
            summary: event.summary,
            failed: !!event.failed,
            ...(runOutcome ? { runOutcome } : {}),
            ms: typeof event.ms === "number" ? event.ms : null,
            hasOutput: !!event.hasOutput,
            output: typeof event.output === "string" ? event.output : "",
          });
        }
        if (active.running === event.id) {
          active.running = "";
          active.runningSince = 0;
          active.runningRepeat = false;
        }
        if (!isViewed) return;
        this._itemsGen++;
        this._schedulePost();
        return;
      }
      case "drafting":
        clearWait();
        active.finishing = false;
        setStatus(draftingLabel(event.calls));
        break;
      case "retrying": {
        this._resetRunLive(active);
        active.finishing = false;
        const waitMs = Number(event.waitMs) > 0 ? Number(event.waitMs) : 0;
        const secs = waitMs >= 1000 ? Math.ceil(waitMs / 1000) : 0;
        const wait = secs ? ` (${secs}s)` : "";
        active.statusUntil = waitMs >= 1000 ? Date.now() + waitMs : 0;
        active.statusKind = event.why === "rate-limit" ? "rate-limit" : event.why === "busy" ? "busy" : "";
        setStatus(event.why === "empty" ? "The reply came back empty; asking again…"
          : event.carriedOn ? "The reply was cut off partway; carrying on…"
          : event.why === "rate-limit" ? (secs ? `Rate limit hit — waiting to replenish${wait}…` : "Rate limit hit — retrying…")
          : event.why === "busy" ? `Gateway busy; retrying${wait}…`
          : `Connection trouble; trying again${wait}…`);
        break;
      }
      case "reviewing": clearWait(); active.finishing = false; setStatus("Reviewing combined edits · one Tool request…"); break;
      case "combined":
        // An expanded result may already cache the sibling or pending report.
        if (isViewed) this.sendStepOutput(event.id);
        return;
      case "compacting": clearWait(); active.finishing = false; setStatus("Summarising the older part of this chat to save tokens…"); break;
      case "compaction-failed":
        clearWait();
        active.finishing = false;
        setStatus(COMPACT_FAILED_STATUS);
        active.noticeUntil = Date.now() + COMPACT_NOTICE_MS;
        active.compactProblem = event.message || "";
        break;
      case "finishing":
        this._resetRunLive(active);
        active.finishing = true;
        active.publishedCount = active.chat.messages.length;
        active.running = "";
        active.runningSince = 0;
        active.runningRepeat = false;
        active.queuedCommand = "";
        active.steps?.clear();
        clearWait();
        if (!noticeUp) setStatus("");
        if (isViewed) this._itemsGen++;
        break;
      case "message": {
        this._resetRunLive(active);
        const newest = active.chat?.messages?.at(-1);
        if (newest?.role === "tool" && newest.tool_call_id) {
          active.steps?.delete(newest.tool_call_id);
          if (active.running === newest.tool_call_id) {
            active.running = "";
            active.runningSince = 0;
            active.runningRepeat = false;
          }
        } else {
          active.running = "";
          active.runningSince = 0;
          active.runningRepeat = false;
          active.steps?.clear();
        }
        active.queuedCommand = "";
        setStatus("");
        clearWait();
        if (active.finishing && active.chat.messages.length === active.publishedCount) return;
        if (!isViewed && newest?.role === "tool") return;
        if (isViewed) this._itemsGen++;
        if (newest?.role === "tool") {
          this._schedulePost();
          return;
        }
        break;
      }
      case "command-queued":
        active.finishing = false;
        active.running = "";
        active.runningSince = 0;
        active.runningRepeat = false;
        active.queuedCommand = event.id || "";
        setStatus("Waiting for the command folder…");
        clearWait();
        if (isViewed) this._itemsGen++;
        break;
      case "running": {
        active.finishing = false;
        const since = typeof event.since === "number" && event.since > 0 ? event.since : Date.now();
        active.running = event.id;
        active.runningSince = since;
        active.runningRepeat = !!event.repeat;
        active.queuedCommand = "";
        if (event.id) {
          const steps = active.steps ??= new Map();
          const prev = steps.get(event.id);
          if (!prev || prev.status !== "done") {
            steps.set(event.id, { status: "running", since: prev?.since || since, repeat: !!event.repeat });
          }
        }
        setStatus("");
        clearWait();
        if (!isViewed) return;
        this._itemsGen++;
        this._schedulePost();
        return;
      }
      case "titled": break; // the new title goes out with the state below
      case "approval":
        active.approvals.push(event);
        if (isViewed) this._itemsGen++;
        if (interactive) {
          const isAsk = event.kind === asks.ASK_TOOL_NAME || event.name === asks.ASK_TOOL_NAME;
          if (!isViewed) {
            // You're reading or working in another chat: a banner there, and a privacy-preserving notification (no question text).
            // A notification that can't be shown, or a "Go back" that can't open the chat, leaves the card waiting.
            const promptText = isAsk
              ? `Solder is waiting for your answer in "${title}".`
              : `Solder is waiting for your approval in "${title}".`;
            Promise.resolve(vscode.window.showInformationMessage(promptText, "Go back"))
              .then((pick) => pick ? this.onMessage({ type: "open", id: active.id }) : undefined)
              .catch(() => { /* the banner in the chat still asks */ });
          } else {
            this.notifyAway(isAsk ? "ask" : "approval", active.id, title);
          }
        }
        break;
      case "approval-done":
        active.approvals = active.approvals.filter((/** @type {any} */ a) => a.id !== event.id);
        active.tools?._invalidateNegRules?.();
        active.tools?._invalidatePathCaches?.();
        if (isViewed) this._itemsGen++;
        break;
      case "usage":
        active.answerTokens = event.answer;
        this.lastAnswers.set(active.id, event.answer);
        if (this.lastAnswers.size > 64) {
          const oldest = this.lastAnswers.keys().next().value;
          if (oldest && oldest !== active.id) this.lastAnswers.delete(oldest);
        }
        this.credits = event.credits || this.credits;
        this.updateStatusBar();
        if (!event.free && event.credits && event.used > 0) {
          const overlapped = !!active.billedOverlap || this.runs.countedSize() > 1;
          const hasPerRequestUsed = Number.isFinite(event.credits.used) && event.credits.used > 0;
          if (overlapped && !hasPerRequestUsed) {
            this.cacheDiscount.resetStretch();
          } else {
            const verdict = this.cacheDiscount.record(event.used, event.cached || 0, event.credits, event.prompt || 0);
            if (verdict) {
              const gw = gatewayOf(String(solderSettings().get("endpoint", "") || ""));
              this.context.globalState?.update(CACHE_DISCOUNT_KEY, { gateway: gw, state: verdict.state });
              if (verdict.changed) this.log.write(`Cache discount: ${verdict.state.value === "on" ? "cached tokens are discounted" : "cached tokens cost the same as the rest"} (${verdict.state.how})`);
            }
            if (overlapped) this.cacheDiscount.resetStretch();
          }
        }
        break;
      case "cache-drop-explained":
      case "cache-drop": {
        const label = event.type === "cache-drop-explained" ? "Cache drop after memory tool change" : "Cache drop";
        const pct = Math.round((event.cached / Math.max(1, event.prompt)) * 100);
        const prevPct = Math.round((event.prevCached / Math.max(1, event.prevPrompt)) * 100);
        this.log.write(`${label}: ${event.cached.toLocaleString("en-US")}/${event.prompt.toLocaleString("en-US")} cached (${pct}%, prev ${event.prevCached.toLocaleString("en-US")}/${event.prevPrompt.toLocaleString("en-US")} = ${prevPct}%, idle ${formatIdle(event.idleMs)})`);
        break;
      }
      case "busy":
        if (isViewed) this._itemsGen++;
        if (event.busy) {
          this.errors.delete(active.id);
          active.finishing = false;
          active.statusStartedAt = active.startedAt || Date.now();
          active.answerTokens = 0;
          this._removeAwayDone(active.id);
          this.unreadChats.delete(active.id);
        } else {
          active.finishing = false;
          setStatus("");
          clearWait();
          this._resetRunLive(active);
          active.running = "";
          active.runningSince = 0;
          active.runningRepeat = false;
          active.queuedCommand = "";
          active.steps?.clear();
          active.approvals = [];
          if (interactive && !isViewed) {
            this.awayDone = [{ id: active.id, title }, ...this.awayDone.filter((entry) => entry.id !== active.id)].slice(0, 16);
            const err = this.errors.get(active.id);
            const failed = !!(err && !err.stopped && !err.paused);
            this.unreadChats.set(active.id, failed ? "error" : "done");
          }
          this.runs.delete(active.id, active);
        }
        break;
      case "error":
        this.errors.set(active.id, { message: event.message, resumable: event.resumable, exhausted: event.exhausted, switchTo: this.switchOffer(event) });
        if (event.credits) { this.credits = event.credits; this.updateStatusBar(); } // a used-up allowance shows as 0 left
        if (interactive) this.notifyAway("error", active.id, title, String(event.message || "").slice(0, 140));
        break;
      case "stopped":
        this.errors.set(active.id, { message: "Stopped.", resumable: true, stopped: true });
        break;
      // The step limit is a pause Solder chose, not a failure: Continue or Stop here.
      case "done":
        if (isViewed) this._itemsGen++;
        if (event.limit) this.errors.set(active.id, { message: `Paused after ${event.limit} steps, the limit for one message. The work so far is saved.`, resumable: true, paused: true });
        if (interactive) this.notifyAway("done", active.id, title, event.limit ? `paused after ${event.limit} steps` : "");
        break;
      case "steer-unsent":
        // Typed while it worked but never delivered: the next message (after a Stop, back into the box instead).
        if (event.send) { setImmediate(() => this.sendQueued(active.chat, event)); return; }
        this.recoverSteering(active.chat, event);
        return;
    }
    this.post();
  }

  // ------------------------------------------------------------ panel messages --

  /** Move only unsent work, never the deleted history or its recipient.
   * The receipt must still address the source chat. @param {string} id @param {any} target */
  redirectDraft(id, target) {
    // Selection text can be reviewed again. Inspection belongs only to its source.
    if (this.preview?.visual?.chat?.id === id) this.preview.visual.revoke();
    const chips = this.drafts.get(id);
    if (chips) for (let i = chips.length - 1; i >= 0; i--) {
      if (chips[i].visual && chips[i].kind === "image") chips.splice(i, 1);
    }
    if (chips) this.drafts.set(target.id, chips);
    this.drafts.delete(id);
    this.draftChats?.delete(id);
    if (this.composerDrafts?.delete(id)) this.composerDrafts.add(target.id);
    const handoffs = [];
    for (const [receipt, reply] of this.draftReplies || []) {
      if ((reply.target || reply.chatId) !== id) continue;
      const moved = reply.target ? { ...reply, target: target.id } : { ...reply, chatId: target.id };
      this.draftReplies.set(receipt, moved);
      handoffs.push(moved);
    }
    this.deliverDraftReply({ type: "moveDraft", chatId: id, target: target.id });
    this.trackDraft(target);
    if (this.view) for (const reply of handoffs) void this.tryPost(this.view, reply);
  }

  /** A stale click or a refused note may outlive the visible source. Keep
   * the conversation now on screen and its tools untouched. @param {string} id */
  recoverOffscreen(id) {
    if (!id || id === this.chat.id || this.runs.has(id) || this.editing?.has(id) ||
        !this.store.takePeerDeletion(id)) return;
    const target = Engine.newChat();
    this.redirectDraft(id, target);
    return target.id;
  }

  /**
   * The open chat as it is now, when another window changed its file since this one read or saved it: its newer turns
   * are shown and built on, not written over. Deleted there, it's closed here. Never while a task here is working in it.
   * @returns {"same" | "changed" | "gone"}
   */
  syncChat(recoverSend = false) {
    if (this.runs.has(this.chat.id)) return "same";
    let how;
    try { how = this.store.refresh(this.chat); } catch { return "same"; }
    if (how === "same") return how;
    this.forgetGrants(this.chat.id);
    this.preview.visual?.revoke();
    this._itemsGen++;
    if (how === "gone") {
      const gone = this.chat;
      this.brainService?.clearChat(gone.id);
      this.subagents?.threads?.clear(gone.id);
      const recover = recoverSend || this.hasDraft(gone.id);
      this.chat = (!recover && this.firstReadableChat(gone.id)) || Engine.newChat();
      if (recover) this.redirectDraft(gone.id, this.chat);
      this.errors.delete(gone.id);
      this._removeAwayDone(gone.id);
      this._resetPostedLive();
    }
    this.useChat(this.chat);
    return how;
  }

  /**
   * Before a chat moves to another model: offer to summarise first when switching would drop the start of an Assist
   * carry-over ("overflow"), carry a large history into a cold Assist session ("cold-assist"), or carry a large
   * untrimmed Assist chat into a billed Tool model ("assist-to-tool"). True to go ahead; false to stay as it is.
   * @param {any} chat @param {string} target
   */
  async confirmSwitch(chat, target) {
    const settings = this.settings();
    const current = String(chat.model || settings.model || "");
    if (!target || target === current) return true;
    let advice;
    try { advice = await this.engine.switchAdvice(chat, target); } catch { return true; }
    if (!advice) return true;
    const name = this.models.find((m) => m.id === target)?.name || target;
    const SUMMARISE = "Summarise, then switch";
    let headline = "";
    let detail = "";
    if (advice.kind === "overflow") {
      headline = `This chat is about ${compact(advice.tokens)} tokens. ${name} would be sent only the newest ${compact(advice.budget)} of it.`;
      detail = `${advice.left.toLocaleString()} earlier message${advice.left === 1 ? "" : "s"} would be left out` +
        (advice.first ? ", your first request in this chat among them" : "") + `. A summary keeps what matters from them: ` +
        `${laneOf(target, settings) === "assist" ? `${name} (Assist — free depending on your gateway)` : "the model this chat is on now"} writes it, then ${name} is sent the summary and the recent turns. (Assist carry-over tokens, in Settings → Advanced, sets how much is sent.)`;
    } else if (advice.kind === "assist-to-tool") {
      headline = advice.cached
        ? `This Assist chat is about ${compact(advice.tokens)} tokens. Switching to ${name} as-is sends that history once to warm the prompt cache.`
        : `This Assist chat is about ${compact(advice.tokens)} tokens. Switching to ${name} as-is will send that history against your allowance on every step.`;
      detail = `Summarising first uses your current Assist model (free depending on your gateway) to condense the conversation into a short recap before ${name} takes over.`;
    } else {
      headline = `This chat is about ${compact(advice.tokens)} tokens. Starting a new ${name} session with the whole history can be slow.`;
      detail = `Summarising first keeps the key facts, file paths and decisions in a short recap so ${name} starts faster (using the Assist model when available — free depending on your gateway).`;
    }
    const pick = await vscode.window.showWarningMessage(
      headline,
      { modal: true, detail },
      ...(this.isChatBusy(chat.id) ? [] : [SUMMARISE]), "Switch anyway");
    if (pick === "Switch anyway") return true;
    if (pick !== SUMMARISE) return false;
    // Another window may have deleted the chat while the question was open: no summary is asked for (and billed) then.
    let how = "same";
    try { how = chat === this.chat ? this.syncChat() : this.store.refresh(chat); } catch { /* As it was. */ }
    if (how === "gone") { this.post(); return false; }
    const summariser = laneOf(target, settings) === "assist" ? target : "";
    const run = this.beginRun(chat, { counted: this.countsTowardCap(chat, summariser) });
    if (!run) { this.post(); return false; }
    this.errors.delete(chat.id);
    const result = await this.executeRun(run, () => run.engine.compactNow(chat, "", summariser ? { summariser } : {}));
    if (result === "done" || result === "nothing") return true;
    if (result === "stopped") { this.post(); return false; }
    vscode.window.showWarningMessage(`Couldn't summarise this chat${run.compactProblem ? ` (${run.compactProblem})` : ""}, so it's still on ${current || "its model"}. ` +
      `Switch again to go ahead without a summary.`);
    this.post();
    return false;
  }

  /** Keep the inputs here. Only a random version travels with webview state.
   * A refresh can replace messages in place on the same chat before Send.
   * While a run is active in this chat, ignore transient step-progress churn
   * so mid-turn steers stay valid during fade-in, while still binding the run
   * identity, chat, scope, recipient, permissions and attachments.
   * @param {any} settings */
  composerVersion(settings) {
    const chat = this.chat;
    const model = this.recipientModel(chat, settings);
    const active = this.runs.get(chat.id) ?? null;
    const editing = !!this.editing?.has(chat.id);
    const liveRun = !!active && !editing;
    /** @type {any[]} */
    const inputs = [
      this.view, chat, chat.id, chat.home, chat.project, chat.folder, this.folderOf(chat),
      ...this.tools.roots(), null, active, editing,
      chat.messages, liveRun ? null : chat.messages.length, liveRun ? null : chat.messages.at(-1), liveRun ? null : this._itemsGen,
      model, laneOf(model, settings), String(solderSettings().get("endpoint", "") || ""),
      settings.modelLocked, settings.readOnly, settings.allowDelegate, this.inlineLimit(),
    ];
    // Keep references and the actual inline values. No extra copies of large pastes.
    for (const a of this.attachments) inputs.push(a, a.id, a.kind, a.file, a.full, a.text, a.name);
    const previous = this._composer;
    if (previous && inputs.length === previous.inputs.length && inputs.every((v, i) => v === previous.inputs[i])) return previous.id;
    this._composer = { inputs, id: crypto.randomUUID() };
    return this._composer.id;
  }

  /** @param {any} chat @param {any} settings */
  recipientModel(chat, settings) {
    const current = settings.modelLocked ? settings.model : chat.model || settings.model;
    if (current || settings.modelLocked || !this.models.length) return String(current || "");
    const ids = this.models.map(m => m.id);
    const tools = ids.filter(id => laneOf(id, settings) === "tool");
    return bestModel(tools.length ? tools : ids);
  }

  /** @param {vscode.TextEditor | undefined} editor */
  editorKey(editor) {
    if (!editor || editor.document.uri.scheme !== "file") return "";
    const { start, end } = editor.selection;
    return JSON.stringify([editor.document.uri.fsPath, editor.document.version, start.line, start.character, end.line, end.character]);
  }

  /** Active file path only, matching what a path-only file chip sends. @param {vscode.TextEditor | undefined} editor */
  editorFileKey(editor) {
    if (!editor || editor.document.uri.scheme !== "file") return "";
    return editor.document.uri.fsPath;
  }

  /** Only native commands may use the programmatic unbound Send path.
   * @param {vscode.WebviewView} view @param {any} message */
  async receiveMessage(view, message) {
    if (this.view !== view) return;
    if (message.type === "send" || message.type === "command") {
      const { type, text, name, arg, file, selection, editorVersion, draftId, chatId, visualIds } = message;
      return this.onMessage({ type, text, name, arg, file, selection, editorVersion, draftId, chatId, visualIds,
        composer: message.composer || "" });
    }
    return this.onMessage(message);
  }

  /** Recheck before side effects and after command waits. A changed view gets
   * the current chips, never an automatic retry. @param {any} message */
  checkComposer(message) {
    if (message.composer === undefined) return true;
    const sameChat = message.chatId === this.chat.id;
    if (sameChat && this.syncChat(true) === "gone") message.restoreTarget = this.chat.id;
    if (!sameChat) message.restoreTarget = this.recoverOffscreen(message.chatId);
    // Held for the chat whose box the returned text goes to: a moved draft's new chat, though its receipt names the old one.
    const waiting = [...(this.draftReplies?.values() || [])].filter(reply => (reply.target || reply.chatId) === message.chatId);
    const pendingEdit = waiting.length > 0;
    const editorOk = message.selection
      ? !!(message.editorVersion && message.editorVersion === this._editorVersion &&
          this._lastEditorKey === this.editorKey(vscode.window.activeTextEditor))
      : message.file
        ? !!(message.editorVersion && this._editorFileVersions?.has(message.editorVersion) &&
            this._lastEditorFileKey === this.editorFileKey(vscode.window.activeTextEditor))
        : true;
    if (sameChat && this.chat.id === message.chatId && this.view && this.view.visible !== false &&
        !this.editing?.has(message.chatId) && !pendingEdit &&
        message.composer === this.composerVersion(this.settings()) &&
        editorOk) return true;

    message.refused = true;
    this._postedItems = null;
    this._lastEditorKey = "\0";
    this._lastEditorFileKey = "\0";
    this._editorFileVersions = new Set();
    this.post();
    this.postEditor();
    if (pendingEdit) {
      // Send waits until the webview takes what came back to this chat's box (an Edit's text, or a message typed while
      // a reply worked that never went), so nothing goes without it. When an earlier refusal's replay went unanswered
      // too, the webview missed it: reloading the panel is offered, which loses nothing.
      const missed = waiting.some(reply => this.replayedReplies?.has(reply));
      for (const reply of waiting) (this.replayedReplies ??= new WeakSet()).add(reply);
      this.replayDraftReplies();
      if (missed) void this.offerPanelReload();
      else vscode.window.showInformationMessage("Solder is putting a message back in this chat's box. Check the box, then send again.");
      return false;
    }
    vscode.window.showInformationMessage("The conversation, recipient or attachments changed. Check the draft and send again.");
    return false;
  }

  /** @param {vscode.WebviewView} view @param {any} payload */
  async tryPost(view, payload) {
    try { if (await view.webview.postMessage(payload) !== false) return true; }
    catch { /* disposed view or failed delivery */ }
    if (payload.type === "state" && this.view === view) this._postedItems = null;
    return false;
  }

  /** Retry only delivery, never the submission. Rebuild state so the cached
   * outcome travels with the current chips, chat and transcript.
   * @param {any} receipt */
  async postReceipt(receipt) {
    const view = this.view;
    if (!view || await this.tryPost(view, receipt)) return;
    for (const delay of [10, 80]) {
      await new Promise(resolve => setTimeout(resolve, delay));
      if (view !== this.view || view.visible === false) return; // ready or visibility replays state
      try { if (await this.post() !== false) return; }
      catch { /* leave the result for the next refresh */ }
    }
  }

  /** @param {any} message */
  async onMessage(message) {
    if (!message.draftId || (message.type !== "send" && message.type !== "command")) return this.handleMessage(message);
    const { draftId, chatId } = message;
    const key = JSON.stringify([chatId, draftId]);
    const previous = this.draftReceipts.get(key);
    if (previous) return this.postReceipt(previous);
    if (this.submitting.has(key)) return;
    this.submitting.add(key);
    // A recovery destination is assigned by the host, never by the composer.
    message = { ...message, restoreTarget: undefined };
    let accepted = false;
    try {
      if (chatId !== this.chat.id && message.composer === undefined) {
        message.restoreTarget = this.recoverOffscreen(chatId);
        return;
      }
      const result = await this.handleMessage(message);
      const local = message.type === "command" && !["direct", "coordinate", "plan", "review", "skill"].includes(message.name);
      accepted = !message.refused && (local || result === true);
    } finally {
      this.submitting.delete(key);
      const receipt = { type: "draftResult", draftId, chatId, accepted, ...(message.restoreTarget ? { target: message.restoreTarget } : {}) };
      this.draftReceipts.set(key, receipt);
      if (this.draftReceipts.size > 32) this.draftReceipts.delete([...this.draftReceipts.keys()][0]);
      void this.postReceipt(receipt);
    }
  }

  /** @param {any} message */
  async handleMessage(message) {
    const bound = message.composer !== undefined && (message.type === "send" || message.type === "command");
    if (bound) {
      if (!this.checkComposer(message)) return;
    } else if (ON_THE_CHAT.has(message.type)) {
      if (this.editing?.has(this.chat.id)) {
        vscode.window.showInformationMessage("Wait for the message edit to finish first.");
        return;
      }
      // What another window did to this chat since, before anything is done to it here.
      const recover = message.type === "command" && !!message.draftId && message.chatId === this.chat.id;
      const synced = this.syncChat(recover);
      if (synced === "gone") {
        if (recover) message.restoreTarget = this.chat.id;
        this.post();
        vscode.window.showInformationMessage("That chat was deleted in another window.");
        return;
      }
      // Something picked by its place in a chat that has just changed under it: shown as it is now, to pick again.
      if (synced === "changed" && BY_PLACE.has(message.type)) { this.post(); return; }
      if (CHANGE_ACTION.has(message.type)) {
        // A click may arrive after navigation or a focus refresh. Call IDs are local
        // to a provider response and can be reused, even within one chat.
        if (message.chatId !== this.chat.id || message.itemsKey !== this.itemsKey() ||
            !Number.isSafeInteger(message.at) || message.at < 0) { this.post(); return; }
        const target = this.chat.messages[message.at];
        if (message.type.endsWith("Task")) {
          if (target?.role !== "user" || target.meta?.resume) return;
        } else if (target?.role !== "tool" || !message.id || target.tool_call_id !== message.id) return;
      }
    }
    switch (message.type) {
      case "ready":
        this._composer = undefined;
        this.noteView++;
        this._postedItems = null;
        this._lastEditorKey = "\0";
        this._lastEditorFileKey = "\0";
        this._editorFileVersions = new Set();
        this._resetPostedLive();
        this.view?.webview.postMessage({ type: "visible", visible: this.view.visible !== false });
        this.post();
        if (this.runs.get(this.chat.id)?.live) this.postLive(true);
        this.postEditor();
        this.replayDraftReplies();
        return;
      case "draftPresence": {
        if (!Array.isArray(message.ids)) return;
        this.composerDrafts = new Set(message.ids.filter((/** @type {any} */ id) => typeof id === "string"));
        // Presence queued before a redirect can name the old chat until the
        // composer processes its receipt. Keep the text-only target reachable.
        for (const reply of [...this.draftReceipts.values(), ...this.draftReplies?.values() || []]) {
          if (reply.target && reply.target !== reply.chatId && this.composerDrafts.delete(reply.chatId))
            this.composerDrafts.add(reply.target);
        }
        this.trackDraft(this._lastEmpty);
        this.trackDraft(this.chat);
        this.post();
        return;
      }
      case "draftReceived":
        if (message.chatId && this.draftReplies?.get(message.receipt)?.chatId === message.chatId)
          this.draftReplies.delete(message.receipt);
        return;
      case "refreshTranscript":
        this._postedItems = null;
        this.post();
        return;
      case "loadEarlier":
        this._itemsExtra = message.all ? Infinity : (this._itemsExtra === Infinity ? Infinity : this._itemsExtra + TRANSCRIPT_STEP);
        this.post();
        return;
      case "stepOutput": return this.sendStepOutput(String(message.id || ""));
      case "send": return this.send(message);
      case "starter": return this.start(String(message.id || ""));
      case "command": return this.command(String(message.name || ""), String(message.arg || "").trim(), message);
      case "chatAction": return this.chatAction(String(message.action || ""), String(message.id || ""));
      case "moveChatProject": return this.moveChatToProject(String(message.id || ""), String(message.project ?? ""));
      case "stop": this.brainService?.cancelReview(); this.targetRun(message)?.engine.stop(); return;
      case "switch-and-resume": {
        // The allowance ran out: this chat (not the default) moves to the Assist twin, which doesn't use it, and carries on.
        const chat = this.chat;
        if (this.isChatBusy(chat.id) || policy.locked("model")) return;
        const target = String(message.model || "");
        if (!this.models.some((m) => m.id === target)) return;
        // The chat this was asked in: a summary first can take a while, and another chat may be open by its end.
        if (!(await this.confirmSwitch(chat, target))) { this.post(); return; }
        if (this.isChatBusy(chat.id) || this.folderMissing(chat)) { this.post(); return; } // Resume is still there
        if (chat === this.chat) this.preview.visual?.revoke();
        if (chat.model !== target) this.forgetGrants(chat.id);
        chat.model = target;
        await this.store.save(chat);
        const run = this.beginRun(chat, { model: target });
        if (!run) { this.post(); return; }
        this.errors.delete(chat.id);
        if (this.chat === chat) this.useChat(chat);
        this.executeRun(run, () => run.engine.resume(chat)).catch(() => {});
        return;
      }
      case "dismiss": this.errors.delete(this.chat.id); this.post(); return;
      case "dismissAway":
        if (typeof message.id === "string" && message.id) {
          this._removeAwayDone(message.id);
          this.post();
        }
        return;
      case "resume": {
        const chat = this.chat;
        if (this.folderMissing(chat) || this.isChatBusy(chat.id)) return;
        const run = this.beginRun(chat);
        if (!run) return;
        this.errors.delete(chat.id);
        this.useChat(chat);
        this.executeRun(run, () => run.engine.resume(chat)).catch(() => {});
        return;
      }
      case "forgetTests":
        if (message.chatId === this.chat?.id) {
          this.testPermissions?.forget(message.chatId);
          this.post();
        }
        return;
      case "forgetRuns":
        // Only the chat on screen, the one whose strip was pressed. A command already running finishes on its approval.
        if (typeof message.chatId === "string" && message.chatId === this.chat?.id) {
          this.forgetCommandGrants(message.chatId);
          this.post();
        }
        return;
      case "decideAsk": {
        const id = typeof message.id === "string" ? message.id : "";
        const ack = (/** @type {boolean} */ ok, /** @type {string} */ error = "") => {
          if (this.view) void this.tryPost(this.view, { type: "ask-ack", id, chatId: String(message.chatId || ""), ok, ...(error ? { error } : {}) });
        };
        const run = this.targetRun(message);
        const asked = run?.approvals?.find((/** @type {any} */ a) => a.id === id);
        if (!run || !asked || message.chatId !== run.id || this.chat?.id !== run.id) {
          ack(false, "This question is no longer active.");
          return;
        }
        // Strict cross-kind isolation: decideAsk only accepts ask_user cards.
        if (asked.kind !== asks.ASK_TOOL_NAME && asked.name !== asks.ASK_TOOL_NAME) {
          ack(false, "Approval kind mismatch.");
          return;
        }
        if (!Array.isArray(message.selected) || typeof message.text !== "string") {
          ack(false, "Invalid answer payload.");
          return;
        }
        const checked = asks.validateAnswer(asked, message.decision, message.selected, message.text);
        if (!checked.ok) {
          ack(false, checked.error);
          return;
        }
        if (typeof run.engine.hasPendingApproval === "function" && !run.engine.hasPendingApproval(id)) {
          ack(false, "Already saving your answer.");
          return;
        }
        const settled = run.engine.waitSettled?.(id) || null;
        run.engine.decide(id, {
          decision: message.decision,
          selected: checked.result.status === "answered" ? checked.result.selected : [],
          text: checked.result.status === "answered" ? checked.result.text : "",
        });
        if (settled) {
          const outcome = await settled.catch((/** @type {any} */ err) => ({
            ok: false,
            error: err instanceof Error ? err.message : "Could not save your answer.",
          }));
          ack(!!outcome?.ok, outcome?.ok ? "" : (outcome?.error || "Could not save your answer."));
          if (!outcome?.ok && this.chat?.id === run.id) {
            this._itemsGen = (this._itemsGen || 0) + 1;
            this.post();
          }
        } else {
          ack(true);
        }
        return;
      }
      case "decide": {
        const run = this.targetRun(message);
        const asked = run?.approvals?.find((/** @type {any} */ a) => a.id === message.id);
        if (!run || !asked) return;
        // Strict cross-kind isolation: command/edit decide never resolves ask_user cards,
        // and answer/skip decisions never resolve command/edit/file approvals.
        if (asked.kind === asks.ASK_TOOL_NAME || asked.name === asks.ASK_TOOL_NAME) {
          if (this.view && message.id) {
            void this.tryPost(this.view, { type: "ask-ack", id: String(message.id), chatId: String(message.chatId || ""), ok: false, error: "Invalid decision for question card." });
          }
          return;
        }
        if (message.decision === "answer" || message.decision === "skip") return;
        if (asked.name === "run_tests" || asked.name === "run") {
          // Answered only from the card in its own chat, on screen.
          if (message.chatId !== run.id || this.chat?.id !== run.id || !["allow", "decline"].includes(message.decision)) return;
          const remember = message.remember === true;
          const note = typeof message.note === "string" ? message.note : "";
          run.engine.decide(message.id, { decision: message.decision, remember, ...(asked.name === "run" || note ? { note } : {}) });
        } else {
          if (!["allow", "decline"].includes(message.decision)) return;
          run.engine.decide(message.id, { decision: message.decision, note: message.note });
        }
        return;
      }
      case "previewApproval": {
        // The change a card is asking about, opened as a diff before you answer (nothing is changed by looking).
        const run = this.targetRun(message);
        const asked = run?.approvals.find((/** @type {any} */ a) => a.id === message.id);
        if (!run || !asked || asked.kind === asks.ASK_TOOL_NAME || asked.name === asks.ASK_TOOL_NAME) return;
        const why = await run.tools.previewChange(asked.name, asked.args);
        if (why) vscode.window.showInformationMessage(`Solder: ${why}`);
        return;
      }
      case "unsteer": {
        // Taken back before it went: back into the box, to change or send later.
        const run = this.targetRun(message);
        if (!run) return;
        const taken = run.engine.takeBack(Number(message.index));
        if (taken) this.recoverSteering(run.chat, taken); else this.post();
        return;
      }
      case "rename": {
        if (this.chat.title === "New chat" && !this.chat.messages.length) return;
        return this.renameChat(this.chat.id, this.chat.title);
      }
      case "memorySettings":
        this.projectsView = null;
        await this.settingsScreen.open("memory", message.pageId ? { brainOpenPage: String(message.pageId) } : {});
        return;
      case "openBrainPage":
        this.projectsView = null;
        await this.settingsScreen.open("memory", { brainOpenPage: String(message.id || "") });
        return;
      case "brainUI": return this.brainService.handleUI(message);
      case "projects": return this.openProjects(String(message.path || ""));
      case "projectsClose": return this.closeProjects();
      case "projectPreview": return this.previewProject(String(message.path || ""));
      case "projectAdd": {
        // With a folder, it's "Use it…" on a project found in this window: only a folder that is one (so it's asked about).
        const given = message.path ? String(message.path) : "";
        if (given && !isProject(given)) return;
        return this.addProject(given || undefined);
      }
      case "projectRename": return this.renameProjectTo(String(message.path || ""), String(message.name ?? ""));
      case "projectRemove": return this.removeProject(String(message.path || ""));
      case "projectChat": return this.newProjectChat(String(message.path || ""));
      case "projectRules": return this.openProjectRules(String(message.path || ""), String(message.name || ""));
      case "projectSkillForm": if (this.projectsView) { Object.assign(this.projectsView, { skillForm: !!message.open, notice: "", noticeKind: "" }); this.post(); } return;
      case "projectSkillNew": return this.createProjectSkill(String(message.path || ""), String(message.name ?? ""), String(message.when ?? ""));
      case "projectSkillSwitch": return this.switchProjectSkill(String(message.path || ""), String(message.name || ""), !!message.on);
      case "projectSkillOpen": return this.projectSkill(String(message.path || ""), String(message.name || ""), "open");
      case "projectSkillDelete": return this.projectSkill(String(message.path || ""), String(message.name || ""), "delete");
      case "projectExport": await this.exportProject(String(message.path || "")); return;
      case "projectReveal": if (this.projects.has(String(message.path || ""))) await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(String(message.path))); return;
      case "attach": return this.attachFiles();
      case "attachTerminal": return this.attachFromTerminalButton();
      case "terminalAction": return this.terminalAction(String(message.id || ""), message.action === "fix" ? "fix" : "explain");
      case "previewAction": return this.previewAction(String(message.id || ""), message.action === "fix" ? "fix" : "explain");
      case "previewFile": {
        const raw = String(message.path || "").slice(0, 2000);
        let parsed;
        try { parsed = parseChatFileRef(raw); } catch { vscode.window.showWarningMessage(`Solder: couldn't preview ${raw}.`); return; }
        let target;
        try { target = this.shownChatPath(parsed.path, parsed); } catch { vscode.window.showWarningMessage(`Solder: couldn't preview ${parsed.path}.`); return; }
        if (!fs.existsSync(target.full)) { vscode.window.showWarningMessage(`Solder: couldn't find ${parsed.path}.`); return; }
        if (!target.inside && !target.scratch && !this.tools.inScratch(target.full)) {
          vscode.window.showWarningMessage("Solder only previews files inside the workspace or scratch folder.");
          return;
        }
        const ok = await this.openPreviewFile(target.full, { focus: true });
        if (!ok) vscode.window.showWarningMessage(`Solder: couldn't preview ${parsed.path}.`);
        return;
      }
      case "previewCode": {
        const ok = await this.preview.openSnippet(String(message.text ?? ""), String(message.lang ?? ""));
        if (!ok) vscode.window.showWarningMessage("Solder: couldn't preview that code block.");
        return;
      }
      case "openUrl": {
        const url = String(message.url || "").trim();
        if (!isLocalhostUrl(url)) return;
        await this.preview.openLocalhostUrl(url);
        return;
      }
      case "attachPaste": return this.attachPaste(String(message.text ?? ""));
      case "attachImage": return this.attachImage(String(message.data ?? ""), String(message.name || "Pasted image"));
      case "removeAttachment": return this.removeAttachment(String(message.id || ""));
      case "openAttachment": return this.openAttachment(String(message.id || ""));
      case "pasteInTerminal": return this.pasteInTerminal(String(message.text ?? ""));
      case "saveCode": return this.saveCode(String(message.text ?? ""), String(message.lang ?? ""));
      case "searchChats": {
        const query = String(message.query ?? "").trim();
        const seq = ++this._searchSeq;
        if (!query) {
          this.view?.webview.postMessage({ type: "chatSearch", query: "", matches: [] });
          return;
        }
        const scoped = this.allScopedChats();
        const byId = new Map(scoped.map((c) => [c.id, c]));
        const hits = await this.store.searchAsync(query, scoped.map((c) => c.id), { isCancelled: () => seq !== this._searchSeq });
        if (seq !== this._searchSeq) return;
        const matches = hits.map(({ id, snippet }) => {
          const row = byId.get(id);
          return row ? { id, snippet, chat: { ...row, dot: this.chatDot(id) } } : { id, snippet };
        });
        this.view?.webview.postMessage({ type: "chatSearch", query, matches });
        return;
      }
      case "editMessage": case "deleteMessage":
        if ((message.chatId && message.chatId !== this.chat.id) || (message.itemsKey && message.itemsKey !== this.itemsKey(this.chat))) return;
        return this.changeMessage(message.type === "editMessage", Number(message.index));
      // Switch immediately in chat so a pending Edit confirmation cannot win the race.
      case "new": {
        if ((this.setup?.view || this.settingsScreen?.view || this.projectsView) && !(await this.showChat())) return;
        // A new chat is in no project (a project's are started from the New chat menu, or the Projects screen). It
        // keeps working where you were, unless that was a project's folder.
        const folder = this.chat.project && this.projects.has(this.chat.project) ? "" : this.chat.folder || "";
        this.chat = Engine.newChat();
        if (folder) this.chat.folder = folder;
        this.settingsScreen?.cancelOpening?.();
        this._itemsExtra = 0;
        this._resetPostedLive();
        this.useChat(this.chat);
        this.projectsView = null;
        this.post();
        return;
      }
      case "open": {
        const chat = this.chatById(message.id);
        if (!chat) {
          if (this.store.unreadable(String(message.id || ""))) {
            vscode.window.showWarningMessage("Solder can't read this chat: its file is damaged. You can delete it from the chats list.");
          }
          return;
        }
        if ((this.setup?.view || this.settingsScreen?.view || this.projectsView) && !(await this.showChat())) return;
        const switched = this.chat?.id !== chat.id;
        // A run may have started while a Settings save was finishing.
        this.chat = this.runs.get(chat.id)?.chat || chat;
        if (switched) {
          this._itemsExtra = 0;
          this._resetPostedLive();
        }
        if (this.syncChat() === "gone") { this.post(); return; } // deleted in another window meanwhile
        // Even when there was no visible overlay, an earlier Settings open may still be loading.
        this.settingsScreen?.cancelOpening?.();
        this.useChat(this.chat);
        this.projectsView = null;
        this._removeAwayDone(this.chat.id);
        this.unreadChats.delete(this.chat.id);
        // A project's chat opened in a window its folder isn't in: add the folder only while no run is active so roots don't shift mid-task.
        if (this.chat.project && this.projects.has(this.chat.project) && this.tools.root() && !this.tools.rootOf(this.chat.project) && this.runs.size === 0) {
          await this.setFolder(this.chat.project, { kind: "open", id: this.chat.id, folder: path.resolve(this.chat.project) });
        }
        this.post();
        if (this.runs.get(this.chat.id)?.live) this.postLive(true);
        return;
      }
      case "delete": {
        const chat = this.chat; // the chat asked about
        if (this.isChatBusy(chat.id)) return;
        if (!(await this.askDelete(chat))) return;
        this.subagents?.threads?.clear(chat.id);
        this.forgetGrants(chat.id);
        this.tools.removeBackups(chat.id);
        this.tools.removeScratch(chat.id);
        this.forgetDraft(chat.id);
        this._removeAwayDone(chat.id);
        this.unreadChats.delete(chat.id);
        this.errors.delete(chat.id);
        this.lastAnswers.delete(chat.id);
        if (this.chat === chat) {
          this.chat = this.firstReadableChat(chat.id) || Engine.newChat();
          this._resetPostedLive();
          this.useChat(this.chat);
        }
        this.post();
        if (this.runs.get(this.chat.id)?.live) this.postLive(true);
        return;
      }
      case "model": {
        if (policy.locked("model")) { vscode.window.showInformationMessage("Your organization sets the model Solder uses."); return; }
        const id = String(message.id || "");
        if (!id || (this.models.length && !this.models.some((m) => m.id === id))) return;
        if (this.isChatBusy(this.chat.id)) { vscode.window.showInformationMessage("Solder can switch models once this reply is done, or press Stop first."); return; }
        const chat = this.chat;
        if (!(await this.confirmSwitch(chat, id))) { this.post(); return; }
        if (this.isChatBusy(chat.id)) { this.post(); return; }
        if (chat === this.chat && id !== chat.model) this.preview.visual?.revoke();
        if (chat.model !== id) this.forgetGrants(chat.id);
        chat.model = id;
        const err = this.errors.get(chat.id);
        if (err && err.switchTo?.model === id) this.errors.set(chat.id, { ...err, switchTo: null });
        this.post();
        await this.store.save(chat);
        return;
      }
      case "defaultModel": {
        // From the model picker's right-click menu: the default for new chats, as Settings → Connection sets it.
        const id = String(message.id || "");
        if (policy.locked("model")) { vscode.window.showInformationMessage("Your organization sets the model Solder uses."); return; }
        if (!this.models.some((m) => m.id === id)) return;
        await solderSettings().update("model", id, vscode.ConfigurationTarget.Global);
        const name = this.models.find((m) => m.id === id)?.name || id;
        vscode.window.showInformationMessage(`Solder: ${name} is now the default model for new chats.`);
        this.post();
        return;
      }
      case "effort":
        if (policy.locked("effort")) { vscode.window.showInformationMessage("Your organization sets the effort Solder uses."); return; }
        this.chat.effort = effortOf(message.level); this.post(); await this.store.save(this.chat); return;
      case "undo": return this.undo(message.id, message.at, this.undoGuard(message));
      case "undoTask": return this.undoTask(message.at, this.undoGuard(message));
      case "reviewTask": return this.reviewTask(message.at);
      case "review": {
        const toolMsg = this.chat.messages[message.at];
        const list = this.messageChanges(toolMsg);
        if (Array.isArray(toolMsg?.meta?.changes)) {
          const entries = netChanges(list.map((entry) => entry.change));
          if (!entries.length) { vscode.window.showInformationMessage("Solder: no changes remain for this step."); return; }
          const { notes } = await this.tools.reviewAll(entries, "Solder: " + (toolMsg.meta.summary || "Subagent changes"));
          if (notes.length) vscode.window.showInformationMessage("Solder: " + notes.join(" · "));
        } else if (toolMsg?.meta?.change) {
          await this.tools.review(toolMsg.meta.change);
        }
        return;
      }
      case "openFile": return this.openFile(message.path, message.line, message.column, message.endLine, message.endColumn);
      case "pathAction": return this.pathAction(String(message.action || ""), String(message.path || "").slice(0, 2000), String(message.shown || "").slice(0, 2000));
      case "folder": return this.chooseFolder();
      case "clearFolder": return this.setFolder("");
      case "setKey": await vscode.commands.executeCommand("solder.setApiKey"); return;
      case "settings": this.projectsView = null; await this.settingsScreen.open(); return;
      case "settingsScreen":
        await this.settingsScreen.handle(message);
        return;
      case "refreshModels": return this.refreshModels();
      case "allowChanges": return this.allowChanges();
      case "setup":
        if (message.action === "start") await this.setup.start();
        else {
          await this.setup.handle(message);
          if (!this.setup.view) { this.resetClient(); await this.refreshModels(); }
        }
        return;
      case "guide": await vscode.commands.executeCommand("solder.openGuide"); return;
      case "feedback": await vscode.commands.executeCommand("solder.feedback"); return;
      case "diagnostics": await vscode.commands.executeCommand("solder.copyDiagnostics"); return;
    }
  }

  /** The Command Palette's Choose a pet: each pet, its corner on or off, and hiding it. */
  async choosePet() {
    const now = this.pet();
    const about = /** @type {Record<string, string>} */ ({
      bit: "a robot at a workbench",
      flux: "a cat on a shelf",
      wisp: "a ghost in a night sky",
      bloop: "an axolotl in a little reef",
      spark: "a tiny dragon by a hearth",
      pip: "a rubber ducky on a desk",
    });
    /** @type {(vscode.QuickPickItem & {word?: string})[]} */
    const items = PET_NAMES.map((name) => ({ label: PET_TITLES[name] || name, description: (about[name] || "") + (now.on && now.pet === name ? " · showing" : ""), word: name }));
    items.push({ label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: now.corner ? "Take its corner away" : "Give it its corner back", description: "the little scene behind it", word: "corner" });
    if (now.on) items.push({ label: "Hide the pet", word: "off" });
    const picked = await vscode.window.showQuickPick(items, { title: "Solder's pet: a small companion over the chat's top right corner" });
    if (picked?.word) await this.command("pet", picked.word);
  }

  /**
   * The pet (/pet): whether it's showing, which one, and whether it has its corner. Yours on this machine, in every
   * window; off until you ask for it. @returns {{ on: boolean, pet: string, corner: boolean }}
   */
  pet() {
    const saved = /** @type {any} */ ((this.context.globalState ? this.context.globalState.get(PET_KEY) : this.petChoice) || {});
    return { on: saved.on === true, pet: PET_NAMES.includes(saved.pet) ? saved.pet : PET_NAMES[0], corner: saved.corner !== false };
  }

  /** @param {{text: string, selection?: boolean, file?: boolean}} message */
  /**
   * A slash command typed in the box: /new, /fork, /compact [what to keep], /rename [name], /assist, /tool,
   * /model [name], /effort [level], /plan [task], /review [fork] [base], /direct task, /coordinate [--review] task, /skill, /settings.
   * (/help opens the guide from the panel; /model with no name, the model menu.)
   * @param {string} name @param {string} arg @param {any} [message]
   */
  async command(name, arg, message = {}) {
    if (!["settings", "pet", "new", "effort"].includes(name) && !(await this.showChat())) return;
    const taskCommand = /^\/(?:plan|review|coordinate|direct)(?:\s|$)/i;
    const info = (/** @type {string} */ text) => { vscode.window.showInformationMessage(text); };
    const busy = () => info(`Solder is working on a reply. /${name} can wait until it's done, or press Stop first.`);
    // Only explicit composer submissions in the same chat can carry Preview chips.
    // A fork or skill setup can switch context while it awaits user input.
    const composer = message.draftId && message.chatId === this.chat.id;
    const visual = message.visualIds?.length || this.attachments.some(a => a.visual);
    if (composer && visual && JSON.stringify(message.visualIds) !== JSON.stringify(this.attachments.filter(a => a.visual).map(a => a.id)))
      return info("The preview chips changed. Check your draft and send again.");
    if (visual && (name === "skill" || (name === "review" && parseReviewArg(arg).fork)))
      return info("Remove the preview chips first or send a message in this chat.");
    switch (name) {
      case "pet": {
        // /pet shows or hides it; a name picks one, "corner" gives or takes its corner, "on" and "off" say which.
        const now = this.pet();
        const word = arg.toLowerCase();
        if (!word) now.on = !now.on;
        else if (word === "on" || word === "off") now.on = word === "on";
        else if (word === "corner") { now.corner = !now.on || !now.corner; now.on = true; }
        else if (PET_NAMES.includes(word)) { now.pet = word; now.on = true; }
        else return info(`/pet takes ${PET_NAMES.join(", ")}, corner, on or off: there's no "${arg}".`);
        this.petChoice = now;
        await this.context.globalState?.update(PET_KEY, now);
        this.post();
        return;
      }
      case "new": return this.onMessage({ type: "new" });
      case "fork": {
        if (this.isChatBusy(this.chat.id)) return busy();
        if (!this.chat.messages.length) return info("There's nothing to fork yet: this chat is empty.");
        const parent = this.chat;
        await this.store.save(parent);
        if (!this.checkComposer(message) || this.chat !== parent) return;
        const fork = Engine.fork(parent);
        await this.store.save(fork);
        if (!this.checkComposer(message) || this.chat !== parent) return;
        this.chat = fork;
        this._resetPostedLive();
        this.useChat(this.chat);
        this.post();
        return;
      }
      case "compact": {
        const chat = this.chat;
        if (this.isChatBusy(chat.id)) return busy();
        if (!chat.messages.length) return info("There's nothing to summarise yet: this chat is empty.");
        const run = this.beginRun(chat);
        if (!run) return;
        this.errors.delete(chat.id);
        const result = await this.executeRun(run, () => run.engine.compactNow(chat, arg));
        if (result === "nothing") info("This chat is already summarised: there's nothing new since.");
        else if (result === "failed") {
          vscode.window.showWarningMessage(`Couldn't summarise this chat${run.compactProblem ? ` (${run.compactProblem})` : ""}. It's unchanged.`);
        }
        this.post();
        return;
      }
      case "rename": {
        if (!arg) return this.onMessage({ type: "rename" });
        if (!this.chat.messages.length) return info("A chat can be renamed once it has a message.");
        this.chat.title = arg.slice(0, 120);
        this.chat.titleSource = "user";
        await this.store.save(this.chat);
        this.post();
        return;
      }
      case "assist":
      case "tool": {
        const settings = this.settings();
        if (settings.modelLocked) return info("Your organization sets Solder's model, so it can't be changed here.");
        if (this.isChatBusy(this.chat.id)) return busy();
        const current = String(this.chat.model || settings.model || "");
        const lane = /** @type {"assist" | "tool"} */ (name);
        if (current && laneOf(current, settings) === lane) {
          const shown = this.models.find((m) => m.id === current)?.name || current;
          return info(`This chat is already on ${lane === "assist" ? "an Assist" : "a Tool"} model (${shown}).`);
        }
        const target = this.laneTarget(current, lane, settings);
        if (!target) {
          return info(lane === "assist"
            ? "No Assist models are configured or listed. Configure Assist models in Settings → Advanced."
            : "No Tool models are listed right now.");
        }
        return this.onMessage({ type: "model", id: target });
      }
      case "model": {
        // No name (from the Command Palette: the panel opens its own menu for a bare /model): a list to pick from.
        if (!arg) {
          const settings = this.settings();
          if (settings.modelLocked) return info("Your organization sets Solder's model, so it can't be changed here.");
          if (!this.models.length) return info("No models are listed yet. Check the connection (Solder: Check connection), or refresh the models from the panel's … menu.");
          const current = this.chat.model || settings.model;
          const picked = await vscode.window.showQuickPick(this.models.map((m) => ({ label: m.name, description: [m.id !== m.name ? m.id : "",
            laneOf(m.id, settings) === "assist" ? "Assist: free (depends on gateway), slower, no thinking level" : "", m.id === current ? "(this chat's)" : ""].filter(Boolean).join(" · "), id: m.id })),
          { title: "This chat's model", matchOnDescription: true });
          return picked && this.checkComposer(message) ? this.onMessage({ type: "model", id: picked.id }) : undefined;
        }
        const wanted = arg.toLowerCase();
        const exact = this.models.filter((m) => m.id.toLowerCase() === wanted || m.name.toLowerCase() === wanted);
        const partial = this.models.filter((m) => m.id.toLowerCase().includes(wanted) || m.name.toLowerCase().includes(wanted));
        const found = exact.length === 1 ? exact[0] : partial.length === 1 ? partial[0] : null;
        if (!found) {
          return info(partial.length > 1 ? `More than one model matches "${arg}": ${partial.slice(0, 6).map((m) => m.name).join(", ")}.`
            : `No model matches "${arg}". Pick one from the model menu beside Send.`);
        }
        return this.onMessage({ type: "model", id: found.id });
      }
      case "effort": {
        const chat = this.chat;
        const levels = [...EFFORT_LEVELS];
        const level = arg ? levels.find((l) => l.startsWith(arg.toLowerCase())) : await vscode.window.showQuickPick(levels, { title: "How hard this chat thinks" });
        if (!level) return arg ? info(`Effort is one of: ${levels.join(", ")}.`) : undefined;
        if (chat === this.chat && this.checkComposer(message)) return this.onMessage({ type: "effort", level });
        return;
      }
      case "direct": {
        const typed = ("/direct " + arg).trim();
        if (this.isChatBusy(this.chat.id) || !arg || taskCommand.test(arg)) {
          if (!message.draftId) this.view?.webview.postMessage({ type: "restore", text: typed });
          return this.isChatBusy(this.chat.id) ? busy() : info("Use /direct <task> to work without subagents. Use one command at a time.");
        }
        return this.send({ composer: message.composer, draftId: message.draftId, chatId: message.chatId, visualIds: message.visualIds,
          text: arg, typed, selection: !!message.selection, file: !!message.file }, "direct");
      }
      case "coordinate": {
        const typed = ("/coordinate " + arg).trim();
        const review = /^--review(?:\s|$)/.test(arg);
        const text = review ? arg.slice(8).trim() : arg;
        const restore = () => !message.draftId && this.view?.webview.postMessage({ type: "restore", text: typed });
        if (this.isChatBusy(this.chat.id)) { restore(); return busy(); }
        if (!text || text.startsWith("--") || taskCommand.test(text)) {
          restore();
          return info("Use one task command at a time. Use /coordinate <task> for shared edits. /coordinate --review <task> allows one additional billed Tool request.");
        }
        const s = this.settings();
        if (readOnly() || s.readOnly || s.allowDelegate === false || s.isSubagent || this.onAssistModel() || this.attachments.some((a) => a.kind === "image")) {
          restore();
          return info("Coordinated edits need a writable Tool chat with delegation enabled and a text request without images.");
        }
        return this.send({ composer: message.composer, draftId: message.draftId, chatId: message.chatId, visualIds: message.visualIds,
          text, typed, selection: !!message.selection, file: !!message.file }, review ? "review" : "plan");
      }
      case "plan": {
        if (this.isChatBusy(this.chat.id)) return busy();
        if (!arg && !this.chat.messages.length && !this.attachments.length) {
          return info("Describe what you want to plan: /plan <task> (or run /plan inside an existing chat).");
        }
        if (!this.chat.messages.length && this.chat.title === "New chat") {
          this.chat.title = (arg ? `Plan: ${arg}` : "Plan").replace(/\s+/g, " ").trim().slice(0, 60);
        }
        const turnEffort = this.settings().cacheDiscount === "on" && !this.onAssistModel() ? "medium" : "";
        return this.send({
          ...(message.draftId ? { composer: message.composer, draftId: message.draftId, chatId: message.chatId, visualIds: message.visualIds } : {}),
          text: arg ? WORKFLOWS.planTask(arg) : WORKFLOWS.planChat,
          typed: arg ? `/plan ${arg}` : "/plan",
          selection: !!message.selection,
          file: !!message.file,
          readOnlyTurn: true,
          turnEffort,
          extraChips: ["Plan · read-only"],
        });
      }
      case "review": {
        if (this.isChatBusy(this.chat.id)) return busy();
        const { fork, base } = parseReviewArg(arg);
        if (base && !validGitRef(base)) {
          return info(`"${base}" isn't a valid git branch, tag or commit (examples: /review main, /review fork main).`);
        }
        if (fork) {
          if (!this.chat.messages.length) return info("There's nothing to fork yet: run /review directly in an empty chat.");
          if (this.folderMissing(this.chat)) return;
          if (this.countsTowardCap(this.chat) && this.runs.countedSize() >= this.runs.maxRuns) {
            return info(`Up to ${this.runs.maxRuns} Tool-lane chats can run at once (Assist chats don't count toward this limit). Wait for one to finish or press Stop first.`);
          }
          const parent = this.chat;
          await this.store.save(parent);
          if (!this.checkComposer(message) || this.chat !== parent || this.isChatBusy(parent.id)) return;
          const parentTitle = String(parent.title || "New chat").replace(/ \((?:fork|review)\)$/, "");
          const review = Engine.fork(parent);
          review.title = `${parentTitle} (review)`;
          await this.store.save(review);
          if (!this.checkComposer(message) || this.chat !== parent || this.isChatBusy(parent.id)) return;
          this.chat = review;
          this._resetPostedLive();
          this.useChat(this.chat);
        } else if (!this.chat.messages.length && this.chat.title === "New chat") {
          this.chat.title = base ? `Review vs ${base}` : "Review my changes";
        }
        const starter = STARTERS.find((s) => s.id === "review");
        const prompt = fork ? WORKFLOWS.reviewFork(base) : base ? WORKFLOWS.reviewBase(base) : (starter?.prompt || "");
        if (!prompt) return;
        const turnEffort = this.settings().cacheDiscount === "on" && !this.onAssistModel() ? "medium" : "";
        return this.send({
          ...(message.draftId ? { composer: message.composer, draftId: message.draftId, chatId: this.chat.id, visualIds: message.visualIds } : {}),
          text: prompt,
          typed: arg ? `/review ${arg}` : "/review",
          selection: !!message.selection,
          file: !!message.file,
          readOnlyTurn: true,
          turnEffort,
          extraChips: [base ? `Review vs ${base} · read-only` : "Review · read-only"],
        });
      }
      case "skill": {
        if (this.isChatBusy(this.chat.id)) return busy();
        if (policy.locked("skillsFolders")) return info("Your organization sets Solder's skills, so you can't add your own.");
        // In read-only mode the model can't write one: made by hand, as Settings' New skill does.
        if (readOnly()) { await this.newSkill(); return true; }
        // Nothing to go on (a new chat, and nothing said about it): made by hand, as Settings' New skill does.
        if (!arg && !this.chat.messages.length) { await this.newSkill(); return true; }
        // The model is told where skills go once you have a folder for them: yours is made now if there's none.
        if (!this.skillsFolder()) {
          const folder = DEFAULT_SKILLS();
          try { fs.mkdirSync(folder, { recursive: true }); } catch (error) { return info(`Solder couldn't make your skills folder (${/** @type {any} */ (error)?.code || error}).`); }
          if (!(await this.addSkillsFolder(folder))) return;
        }
        if (!this.checkComposer(message)) return;
        return this.send({ composer: message.composer, draftId: message.draftId, chatId: message.chatId, text: arg ? SKILL.about(arg) : SKILL.fromChat });
      }
      case "settings": await this.settingsScreen.open(arg.toLowerCase()); return;
      default: return info(`There's no /${name} command.`);
    }
  }

  /**
   * Ask before deleting a chat, and delete it only as it was when you said yes: one another window added to while
   * the question was open is shown as it is now and asked about again, never deleted unseen. A new title alone
   * doesn't count. One deleted in another window meanwhile isn't asked about (again).
   * @param {any} chat @returns {Promise<boolean>} whether it's gone: deleted here, or already in another window
   */
  async askDelete(chat) {
    for (let asked = 0; asked < 3; asked++) {
      // Read again even if the file's stamp looks the same (a reload brings new messages, so the transcript is sent
      // again), and shown as it is now before asking again.
      const shown = this.store.revision(chat);
      // And the file as this window last read or wrote it: a save here that didn't land isn't another window's change.
      const seen = this.store.seen(chat.id);
      if (shown === null) {
        // Deleted in another window: nothing to ask; it goes from here as if deleted here.
        vscode.window.showInformationMessage(`The chat "${chat.title}" was deleted in another window.`);
        return true;
      }
      if (asked) this.post();
      const pick = await vscode.window.showWarningMessage(asked
        ? `The chat "${chat.title}" changed in another window while you were deciding. Delete it as it is now?`
        : `Delete the chat "${chat.title}"?`, { modal: true }, "Delete");
      if (pick !== "Delete" || this.isChatBusy(chat.id)) return false;
      const removed = this.removeChat(chat.id, chat.title, { revision: shown, seen });
      if (removed === "changed") continue;
      if (removed === false) vscode.window.showInformationMessage("Another window is using this chat. Wait for it to finish before deleting.");
      return removed === true;
    }
    vscode.window.showInformationMessage("This chat keeps changing in another window. Try deleting it again once that window is done.");
    return false;
  }

  /**
   * The store's remove, with a chat file it can't read or lock (busy, or not allowed) said so and left as it is: null
   * then. @param {string} id @param {string} title @param {{revision?: string, seen?: string, unreadable?: boolean}} how
   */
  removeChat(id, title, how) {
    try { return this.store.remove(id, how); }
    catch (error) {
      const code = /** @type {any} */ (error)?.code;
      vscode.window.showWarningMessage(`Solder couldn't delete the chat "${title || "Untitled"}"${code ? ` (${code})` : ""}. Try again in a moment.`);
      return null;
    }
  }

  /**
   * A listed chat whose file is damaged can't be opened, so it's deleted from the list: asked first, and deleted only
   * while its file still can't be read. @param {string} id
   */
  async deleteUnreadable(id) {
    const listed = this.store.list().find((c) => c.id === id);
    if (!listed || this.runs.has(id) || !this.store.unreadable(id)) return;
    const title = listed.title || "Untitled";
    const pick = await vscode.window.showWarningMessage(`Solder can't read the chat "${title}": its file is damaged. Delete it?`,
      { modal: true }, "Delete");
    if (pick !== "Delete") return;
    const removed = this.removeChat(id, title, { unreadable: true });
    if (removed === false) vscode.window.showInformationMessage("Another window is using this chat. Wait for it to finish before deleting.");
    else if (removed === "changed") vscode.window.showInformationMessage(`The chat "${title}" can be read again, so it wasn't deleted.`);
    else if (removed === true) {
      this.subagents?.threads?.clear(id);
      this.forgetGrants(id);
      this.tools.removeBackups(id);
      this.tools.removeScratch(id);
      this.forgetDraft(id);
      this._removeAwayDone(id);
      this.unreadChats.delete(id);
      this.errors.delete(id);
      this.lastAnswers.delete(id);
    }
    this.post();
  }

  /** Admission can replace the chat while the input box is open. Keep only
   * the requested ID and the dialog's initial text. @param {string} id @param {string} value */
  async renameChat(id, value) {
    const title = await vscode.window.showInputBox({ title: "Rename this chat", value,
      validateInput: (input) => input.trim() ? null : "A chat needs a name." });
    if (!title?.trim()) return;
    if (this.chat.id === id && this.syncChat() === "gone") { this.post(); return; }
    const target = this.chatById(id);
    if (!target) return;
    target.title = title.trim().slice(0, 120);
    target.titleSource = "user";
    await this.store.save(target);
    this.post();
  }

  /**
   * From the chats dropdown's right-click menu, on any chat (not only the open one).
   * @param {string} action pin, unpin, rename, fork, archive, unarchive or delete @param {string} id
   */
  async chatAction(action, id) {
    const current = id === this.chat.id;
    // Prefer the open copy or active running copy: editing a disk reload would be overwritten on its next save.
    const chat = this.chatById(id);
    if (!chat) return action === "delete" ? this.deleteUnreadable(id) : undefined;
    const busy = () => vscode.window.showInformationMessage("Solder is working on a reply. That can wait until it's done, or press Stop first.");
    switch (action) {
      case "pin": chat.pinned = true; chat.archived = false; break;
      case "unpin": chat.pinned = false; break;
      case "archive": chat.archived = true; chat.pinned = false; break;
      case "unarchive": chat.archived = false; break;
      case "removeFromProject": return this.moveChatToProject(id, "");
      case "moveToProject": {
        const curKey = chat.project && this.projects.has(chat.project) ? projectKey(chat.project) : "";
        /** @type {(vscode.QuickPickItem & {folder: string})[]} */
        const items = this.projects.paths()
          .filter((folder) => projectKey(folder) !== curKey && !this.projectNames.get(projectKey(folder))?.missing && fs.existsSync(folder))
          .map((folder) => ({ label: this.projectName(folder), description: folder, folder }));
        if (curKey) items.push({ label: "Other chats", description: "Remove from project", folder: "" });
        if (!items.length) { vscode.window.showInformationMessage("Solder: there are no other projects to move this chat to."); return; }
        const pick = await vscode.window.showQuickPick(items, { title: `Move "${chat.title}" to a project`, placeHolder: "Choose a project" });
        if (!pick) return;
        return this.moveChatToProject(id, pick.folder);
      }
      case "rename": return this.renameChat(id, chat.title);
      case "fork": {
        if (this.isChatBusy(chat.id)) return busy();
        if (!chat.messages.length) return;
        if (current) await this.store.save(chat);
        this.chat = Engine.fork(chat);
        await this.store.save(this.chat);
        this._resetPostedLive();
        this.useChat(this.chat);
        this.post();
        return;
      }
      case "delete": {
        if (this.isChatBusy(chat.id)) return busy();
        if (!(await this.askDelete(chat))) return;
        this.subagents?.threads?.clear(chat.id);
        this.forgetGrants(chat.id);
        this.tools.removeBackups(chat.id);
        this.tools.removeScratch(chat.id);
        this.forgetDraft(chat.id);
        this._removeAwayDone(chat.id);
        this.unreadChats.delete(chat.id);
        this.errors.delete(chat.id);
        this.lastAnswers.delete(chat.id);
        if (this.chat.id === chat.id) {
          this.chat = this.firstReadableChat(chat.id) || Engine.newChat();
          this._resetPostedLive();
          this.useChat(this.chat);
        }
        this.post();
        if (this.runs.get(this.chat.id)?.live) this.postLive(true);
        return;
      }
      default: return;
    }
    await this.store.save(chat);
    this.post();
  }

  /**
   * Move any chat into one of your trusted projects, or back to Other chats (when `targetFolder` is "").
   * Updates `chat.project` and aligns `chat.folder` (keeping a subfolder already inside the target project),
   * and refreshes the active chat's tools/skills immediately.
   * @param {string} id @param {string} targetFolder
   */
  async moveChatToProject(id, targetFolder) {
    const current = id === this.chat.id;
    const chat = this.chatById(id);
    if (!chat) return;
    if (this.isChatBusy(chat.id)) {
      vscode.window.showInformationMessage("Solder is working in this chat. Move it once the reply finishes, or press Stop first.");
      return;
    }
    const target = String(targetFolder || "").trim();
    const curFolder = this.folderOf(chat);
    const root = this.tools.root();
    const curFull = curFolder ? (path.isAbsolute(curFolder) ? path.resolve(curFolder) : (root ? path.resolve(root, curFolder) : "")) : "";

    if (target) {
      if (!this.projects.has(target)) return;
      const full = path.resolve(target);
      if (!fs.existsSync(full)) {
        vscode.window.showWarningMessage(`Solder: the project folder "${full}" couldn't be found.`);
        return;
      }
      const key = projectKey(full);
      if (chat.project && projectKey(chat.project) === key && !chat.archived) return;
      chat.project = full;
      chat.archived = false;
      const alreadyInside = !!curFull && (projectKey(curFull) === key || curFull.toLowerCase().startsWith(full.toLowerCase() + path.sep));
      if (!alreadyInside) {
        chat.folder = root && this.tools.rootOf(full) ? this.relativeOrFull(full, chat) : full;
      }
    } else {
      if (!chat.project) return;
      const oldKey = projectKey(chat.project);
      delete chat.project;
      // Keep the chat visible in this window's Other chats if its old home was the project folder outside this window.
      if (root && (!chat.home || projectKey(chat.home) === oldKey)) chat.home = root;
      if (curFull && projectKey(curFull) === oldKey) chat.folder = "";
    }

    if (current) this.preview.visual?.revoke();
    this.forgetGrants(chat.id);
    if (chat.messages.length) await this.store.save(chat);
    if (current) this.useChat(this.chat);
    this.post();
  }

  /** A starter card: its prompt, as your first message, in a chat named after it. @param {string} id */
  async start(id) {
    const starter = STARTERS.find((s) => s.id === id);
    if (!starter || this.isChatBusy(this.chat.id) || this.chat.messages.length) return;
    this.chat.title = starter.title;
    await this.send({ text: starter.prompt });
  }

  /** @param {string} chatId */
  stillInChat(chatId) {
    if (this.chat.id === chatId) return true;
    vscode.window.showInformationMessage("The chat changed. Nothing was sent. Try again in the intended chat.");
    return false;
  }

  /**
   * From the editor's right-click menu, with text selected: "explain" or "fix" sends it (with the selection, and
   * for a fix the problems VS Code shows in it); "add" opens the panel with the selection attached, to ask your own.
   * @param {"explain" | "fix" | "add"} kind
   */
  async fromEditor(kind) {
    const chatId = this.chat.id;
    const editor = vscode.window.activeTextEditor; // taken before the panel gets focus
    const picked = editor ? this.selectionBlock(editor) : null; // and the selection with it
    if (!editor || !picked) return;
    const range = editor.selection;
    // Add to chat names the selection it starts on and tells a page already there that it has started: the page takes it
    // only while that selection is the one shown, and not after a click on its chip in between.
    const add = kind === "add" ? { id: crypto.randomUUID(), place: this.selectionPlace(editor) } : null;
    if (add && this.view) void this.tryPost(this.view, { type: "addStarted", id: add.id });
    await vscode.commands.executeCommand("solder.chat.focus");
    if (!(await this.showChat(chatId)) || !this.stillInChat(chatId)) return;
    if (add) { this.view?.webview.postMessage({ type: "attachSelection", chatId, ...add }); return; }
    let text = kind === "fix" ? SELECTION.fix : SELECTION.explain;
    if (kind === "fix") {
      const lines = vscode.languages.getDiagnostics(editor.document.uri)
        .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning && d.range.intersection(range))
        .slice(0, 20).map((d) => `- line ${d.range.start.line + 1}: ${d.message.split("\n")[0]}`);
      if (lines.length) text += "\n\n" + SELECTION.problems(lines);
    }
    await this.send({ chatId, text, selection: true, editor, picked });
  }

  /** Put keyboard focus in the composer input box. */
  focusInput() {
    this.view?.webview.postMessage({ type: "focusInput" });
  }

  /**
   * From VS Code's lightbulb Quick Fix menu (`Ctrl+.` → "Fix with Solder"): grabs a tight window around the
   * diagnostic(s), attaches them with the exact error text, and sends a fix request.
   * @param {vscode.Uri} uri @param {vscode.Range} range @param {readonly vscode.Diagnostic[]} diagnostics
   */
  async fixDiagnostic(uri, range, diagnostics) {
    const chatId = this.chat.id;
    if (!uri || uri.scheme !== "file") return;
    let document;
    try { document = await vscode.workspace.openTextDocument(uri); } catch { return; }
    if (!this.stillInChat(chatId)) return;
    const relevant = (Array.isArray(diagnostics) && diagnostics.length ? diagnostics : vscode.languages.getDiagnostics(uri)
      .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning && (!range || d.range.intersection(range))))
      .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning);
    if (!relevant.length) return;
    this.useChat(this.chat);
    const minLine = Math.min(...relevant.map((d) => d.range.start.line));
    const maxLine = Math.max(...relevant.map((d) => d.range.end.line));
    const firstLine = Math.max(0, minLine - 10);
    const lastLine = Math.min(document.lineCount - 1, maxLine + 10);
    const fullRange = new vscode.Range(firstLine, 0, lastLine, document.lineAt(lastLine).text.length);
    let snippet = document.getText(fullRange);
    if (snippet.length > MAX_SELECTION_CHARS) snippet = snippet.slice(0, MAX_SELECTION_CHARS) + CONTEXT.cutShort;
    const shown = this.tools.shown(uri.fsPath);
    const fence = fenceFor(snippet);
    const picked = {
      block: CONTEXT.selected(shown, firstLine + 1, lastLine + 1, document.languageId, snippet, fence),
      chip: `${path.basename(shown)}:${firstLine + 1}–${lastLine + 1}`,
    };
    const lines = relevant.slice(0, 10).map((d) => `- line ${d.range.start.line + 1}: ${d.message.split("\n")[0]}` + (d.source ? ` (${d.source})` : ""));
    await vscode.commands.executeCommand("solder.chat.focus");
    if (!(await this.showChat(chatId)) || !this.stillInChat(chatId)) return;
    await this.send({ chatId, text: `${SELECTION.fix}\n\n${SELECTION.problems(lines)}`, selection: true, picked });
  }

  /**
   * Source Control "Generate commit message" action (`scm/title` or Command Palette): reads the staged diff
   * (or working-tree diff if nothing is staged) via hardened `git`, asks the Assist twin when available (free on
   * metered setups) else the configured model, and writes the message directly into VS Code's Git commit box.
   * @param {any} [scmArg]
   */
  async generateCommitMessage(scmArg) {
    try { policy.gate(); } catch (error) {
      vscode.window.showWarningMessage(`Solder: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const gitExt = vscode.extensions.getExtension("vscode.git");
    if (gitExt && !gitExt.isActive) await gitExt.activate().catch(() => {});
    const api = gitExt?.exports?.getAPI?.(1);
    const repos = Array.isArray(api?.repositories) ? api.repositories : [];
    const targetRoot = scmArg?.rootUri?.fsPath?.toLowerCase?.()
      || vscode.window.activeTextEditor?.document?.uri?.fsPath?.toLowerCase?.()
      || this.tools.root()?.toLowerCase?.() || "";
    const repo = repos.find((/** @type {any} */ r) => r.rootUri?.fsPath && targetRoot && (targetRoot === r.rootUri.fsPath.toLowerCase() || targetRoot.startsWith(r.rootUri.fsPath.toLowerCase() + path.sep)))
      || repos[0];
    if (!repo?.rootUri?.fsPath) {
      vscode.window.showInformationMessage("Solder: no Git repository found in this workspace.");
      return;
    }
    const settings = this.settings();
    if (!String(solderSettings().get("endpoint", "")).trim()) {
      vscode.window.showInformationMessage("Solder isn't set up yet. Run Solder: Guided setup first.");
      return;
    }
    if (!this.models.length) await this.refreshModels().catch(() => {});
    const allowed = settings.modelAllowed;
    const ok = (/** @type {string} */ id) => !!id && (!allowed || allowed(id));
    const current = (settings.modelLocked ? settings.model : this.chat?.model || settings.model) || this.models[0]?.id || "";
    const currentLane = current ? laneOf(current, settings) : "tool";
    const twin = current && currentLane === "tool" ? this.laneTarget(current, "assist", settings) : "";
    const anyAssist = this.models.map((m) => m.id).filter((id) => ok(id) && laneOf(id, settings) === "assist");
    const freeModel = ok(twin) ? twin : (anyAssist.length ? bestModel(anyAssist) : "");
    const primary = ok(current) ? current : (this.models.find((m) => ok(m.id))?.id || "");
    if (!freeModel && !primary) {
      vscode.window.showInformationMessage("Solder: choose a model first before generating a commit message.");
      return;
    }
    const repoKey = path.resolve(repo.rootUri.fsPath).toLowerCase();
    const gen = (this._scmGen.get(repoKey) || 0) + 1;
    this._scmGen.set(repoKey, gen);
    const initialInput = String(repo.inputBox?.value ?? "");
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.SourceControl, title: "Solder: generating commit message…", cancellable: true },
      async (_progress, token) => {
        const controller = new AbortController();
        const sub = token.onCancellationRequested(() => controller.abort());
        try {
          const { staged, diff } = await this.tools.commitDiff(repo.rootUri.fsPath, controller.signal);
          if (!diff) {
            vscode.window.showInformationMessage("Solder: there are no staged or modified changes to describe.");
            return;
          }
          const prompt = TEXTS.commitMessageRequest(diff, staged);
          const ask = (/** @type {string} */ model, /** @type {boolean} */ assist) => this.replyFor(null, {
            model, signal: controller.signal,
            ...(assist
              ? { assist: true, stream: false, messages: [{ role: "user", content: prompt }] }
              : { effort: "low", stream: false, messages: [{ role: "system", content: TEXTS.commitMessageSystem }, { role: "user", content: prompt }] }),
          });
          let raw = "";
          if (freeModel) {
            try { raw = (await ask(freeModel, true))?.content || ""; } catch (error) {
              if (controller.signal.aborted) return;
              raw = "";
            }
          }
          if (!cleanCommitMessage(raw) && primary && primary !== freeModel) {
            raw = (await ask(primary, laneOf(primary, settings) === "assist"))?.content || "";
          }
          if (controller.signal.aborted || this._scmGen.get(repoKey) !== gen) return;
          const message = cleanCommitMessage(raw);
          if (!message) {
            vscode.window.showWarningMessage("Solder couldn't generate a commit message (empty reply).");
            return;
          }
          // Never clobber text the user started typing into the Source Control input box while generating.
          if (String(repo.inputBox?.value ?? "") !== initialInput) return;
          repo.inputBox.value = message;
        } catch (error) {
          if (!controller.signal.aborted) {
            vscode.window.showWarningMessage(`Solder: couldn't generate commit message. ${error instanceof Error ? error.message : String(error)}`);
          }
        } finally {
          sub.dispose();
        }
      },
    );
  }

  /**
   * Per-chat scratch folder to announce once per uncompacted epoch on a Tool-lane user message (kept out of
   * systemPrompt so chats in the same workspace share a byte-identical prefix and /fork inherits a warm cache).
   * Returns "" when read-only, on Assist (which puts scratchFolder in assistSetup), or already announced in this epoch.
   * @param {any} chat
   */
  scratchNoteFor(chat) {
    if (readOnly() || !chat?.id || this.onAssistModel(chat)) return "";
    const dir = this.tools.scratchPath(chat.id);
    if (!dir) return "";
    const start = chat.compaction ? chat.compaction.through : 0;
    const already = (chat.messages || []).slice(start).some((/** @type {any} */ m) =>
      m.role === "user" && typeof m.meta?.scratch === "string" && m.meta.scratch.toLowerCase() === dir.toLowerCase());
    return already ? "" : dir;
  }

  /** Shared per-turn context prefix (notes, working folder header, per-chat scratch path). @param {any} chat */
  turnContextPrefix(chat) {
    const parts = [];
    for (const note of chat.notes || []) parts.push(note);
    const working = (chat.folder || chat.project) && this.folderOf(chat);
    if (working) parts.push(CONTEXT.workingIn(working));
    const scratch = this.scratchNoteFor(chat);
    if (scratch) parts.push(CONTEXT.scratch(scratch));
    return { parts, scratch };
  }

  /** @param {any} chat */
  steerRecipient(chat) {
    const s = this.settings();
    const model = this.recipientModel(chat, s);
    return { model, lane: laneOf(model, s), endpoint: String(solderSettings().get("endpoint", "") || ""),
      project: String(chat.project || ""), folder: this.folderOf(chat), readOnly: !!s.readOnly || !!readOnly() };
  }

  /** A queued message that never went with a step: now as a message of its own in that same chat. @param {any} target @param {any} queued */
  async sendQueued(target, queued) {
    // Deleted between the end of its reply and now: nothing is sent, and there's no box to put it back in.
    if (!target?.id || this.store?.removed?.has(target.id)) return;
    if (this.store?.known?.has(target.id) && this.store.file && !fs.existsSync(this.store.file(target.id))) return;
    const restoreParts = Array.isArray(queued.restore) ? queued.restore : [];
    // Never deliver or honor attachments across a different chat.
    if (restoreParts.some((part) => part?.chatId && part.chatId !== target.id)) return;
    const original = this.steerRecipient(target);
    const kept = [];
    const seen = new Set();
    for (const part of restoreParts) {
      for (const a of part?.kept || []) {
        if (!a || a.kind === "image" || a.visual) continue;
        const key = attachmentKey(a);
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        kept.push(a);
      }
    }
    // Revalidate all path attachments concurrently off the UI thread, and share the results with recoverSteering.
    const pathSet = new Set();
    for (const a of kept) if (a.kind === "path" && a.full) pathSet.add(a.full);
    for (const part of restoreParts) {
      for (const a of part?.attachments || []) if (a?.kind === "path" && a.full) pathSet.add(a.full);
    }
    /** @type {Map<string, boolean>} */
    const knownExists = new Map();
    if (pathSet.size) {
      const checked = await Promise.all([...pathSet].map(async (full) => /** @type {[string, boolean]} */ ([full, await fileExistsAsync(full)])));
      for (const [full, ok] of checked) knownExists.set(full, ok);
      // Re-check chat deletion and concurrent run state after awaiting share I/O.
      if (this.store?.removed?.has(target.id)) return;
      if (this.store?.known?.has(target.id) && this.store.file && !fs.existsSync(this.store.file(target.id))) return;
    }
    // Nothing that changed while waiting for a share may redirect the queued message.
    const recipient = this.steerRecipient(target);
    const shifted = (/** @type {any} */ r) => r && (r.model !== recipient.model || r.endpoint !== recipient.endpoint ||
      r.project !== recipient.project || r.lane !== recipient.lane || r.readOnly !== recipient.readOnly || r.folder !== recipient.folder);
    if (this.runs.has(target.id) || this.folderMissing(target) || vscode.workspace.isTrusted === false || policy.error ||
        shifted(original) || restoreParts.some(part => shifted(part.recipient)) ||
        kept.some(a => a.kind === "path" && !(a.full && knownExists.get(a.full)))) {
      this.recoverSteering(target, queued, knownExists);
      return;
    }
    const extraAttached = kept.filter((a) => a.kind === "path" && a.full).map((a) => String(a.full).toLowerCase());
    const run = this.beginRun(target, { extraAttached });
    if (!run) { this.recoverSteering(target, queued, knownExists); return; }
    run.recipient = recipient;
    this.errors.delete(target.id);
    const savedNotes = Array.isArray(target.notes) ? [...target.notes] : [];
    const { parts, scratch } = this.turnContextPrefix(target);
    if (queued.context) parts.push(queued.context);
    const context = parts.join("\n\n");
    target.notes = [];
    const before = target.messages.length;
    // Refused before it was saved as a message (another window's batch, say): back in the box, as after a Stop.
    const admitted = () => target.messages.slice(before).some((/** @type {any} */ m) => m.role === "user");
    run.completion = this.executeRun(run, () => run.engine.ask(target, queued.text, { context, chips: queued.chips, attachments: kept, ...(scratch ? { scratch } : {}) }))
      .catch(() => {}).finally(() => {
        if (!admitted()) {
          if (savedNotes.length) target.notes = [...savedNotes, ...(target.notes || [])];
          this.recoverSteering(target, queued, knownExists);
        }
      });
  }

  /**
   * What was typed while Solder worked and never went (a Stop, a failure, taken back, or refused as a message of its
   * own): back in its own chat's box once, before anything typed there since, with what it had attached that can still
   * be reviewed; what can't is named. Never sent again by itself, and nothing for a deleted chat.
   * @param {any} chat @param {{text?: string, restore?: any[]}} queued @param {Map<string, boolean>} [knownExists]
   */
  recoverSteering(chat, queued, knownExists) {
    const id = chat?.id;
    if (!id || this.store?.removed?.has(id)) return;
    const parts = queued.restore?.length ? queued.restore : [{ typed: queued.text || "" }];
    const text = parts.map((part) => String(part.typed || "")).filter(Boolean).join("\n\n");
    const dropped = parts.flatMap((part) => part.dropped || []);
    const box = this.drafts.get(id) || [];
    const seen = new Set(box.map(attachmentKey).filter(Boolean));
    const exists = (/** @type {string} */ full) => knownExists?.has(full) ? !!knownExists.get(full) : fs.existsSync(full);
    for (const a of parts.flatMap((part) => part.attachments || [])) {
      const key = attachmentKey(a);
      if (key && seen.has(key)) continue; // attached again since: that one stays
      if (a.kind === "path" && !(a.full && exists(a.full))) dropped.push(`${a.name} (no longer there)`);
      else if (box.length >= MAX_ATTACHMENTS) dropped.push(`${attachmentLabel(a)} (the box is full)`);
      else {
        box.push(a);
        if (key) seen.add(key);
      }
    }
    if (box.length) this.drafts.set(id, box);
    // Acknowledged by the webview, and given again to a new one until it is.
    if (text) this.deliverDraftReply({ type: "editText", chatId: id, text });
    if (dropped.length) vscode.window.showInformationMessage(`Your message for "${chat.title}" is back in its box, not sent. Not kept: ${dropped.join(", ")}.`);
    this.post();
  }

  async send(message, /** @type {"direct" | "plan" | "review" | undefined} */ route = undefined) {
    if (!message.composer) {
      const target = message.type === "send" ? undefined : message.chatId || this.chat.id;
      if (!(await this.showChat(target)) || (target && !this.stillInChat(target))) return;
    }
    const coordinate = route === "direct" ? undefined : route;
    if (this.editing?.has(this.chat.id)) return;
    // Both composer and editor commands arrive here. On cross-window deletion
    // keep unsent work in a fresh draft, away from any neighboring conversation.
    const recover = message.type === "send" && (!message.chatId || message.chatId === this.chat.id);
    if (!message.composer && this.syncChat(recover) === "gone") {
      if (message.type === "send") {
        const target = recover ? this.chat.id : message.chatId;
        this.post();
        if (message.draftId) message.restoreTarget = target;
        if (message.type === "send" && !message.draftId && message.text)
          this.view?.webview.postMessage({ type: "restore", chatId: target, text: message.text, prepend: true });
        vscode.window.showWarningMessage("That chat was deleted elsewhere. Nothing was sent. Review the draft before sending.");
        return;
      }
      if (message.picked) { this.stillInChat(message.chatId); this.post(); return; }
      this.chat = Engine.newChat(); this.useChat(this.chat);
    }
    const chat = this.chat;
    const active = this.runs.get(chat.id) ?? null;
    if (message.chatId && message.chatId !== chat.id) return;
    const restoreText = () => message.draftId ? "" : String(message.typed || message.text || "").trim();
    const marked = this.attachments.filter(a => a.visual);
    const inspection = marked.find(a => a.kind === "image");
    const visual = this.preview.visual;
    if (marked.length || message.visualIds?.length) {
      try {
        if (active || message.chatId !== chat.id || !vscode.workspace.isTrusted ||
            JSON.stringify(message.visualIds) !== JSON.stringify(marked.map(a => a.id))) throw new Error(STALE);
        const whole = this.inlineAttachments();
        if (marked.some(a => a.kind !== "image" && !whole.has(a))) throw new Error("Remove a large attachment to include the preview selection.");
        if (inspection) {
          if (!visual || this.attachments.filter(a => a.kind === "image").length !== 1) throw new Error(STALE);
          visual.validate(inspection);
        }
      } catch (error) {
        vscode.window.showWarningMessage(/** @type {Error} */ (error).message);
        if ((message.type === "send" || message.typed || message.visualIds?.length) && restoreText())
          this.view?.webview.postMessage({ type: "restore", chatId: chat.id, text: restoreText() });
        return;
      }
    }
    if (this.folderMissing(chat)) {
      const typed = restoreText();
      if (typed) this.view?.webview.postMessage({ type: "restore", chatId: chat.id, text: typed });
      return;
    }
    this.useChat(chat);
    // Images can't go to an Assist model: nothing is sent, and your words go back in the box.
    if (!active && this.attachments.some((a) => a.kind === "image") && this.onAssistModel(chat)) {
      vscode.window.showInformationMessage(`${IMAGES_NEED_TOOLS} Or remove the image to send the rest.`);
      const typed = restoreText();
      if (typed) this.view?.webview.postMessage({ type: "restore", chatId: chat.id, text: typed });
      return;
    }
    // While it works, what you add goes with the next step, as text: an image waits above the box for your next message.
    const images = this.attachments.filter((a) => a.kind === "image");
    if (active && images.length) {
      const typed = String(message.text || "").trim();
      vscode.window.showInformationMessage("An image goes with your next message, once this reply is done: it's kept above the box until then.");
      if (!typed && this.attachments.length === images.length) return;
      this.attachments = this.attachments.filter((a) => a.kind !== "image");
    }
    const attached = this.attachmentParts();
    // Something attached and nothing typed: it still goes, with a line saying so.
    const text = String(message.text || "").trim() || (attached.length ? CONTEXT.attachedOnly : "");
    if (!text) return;
    // Sent by its path: from here this chat's task may read it without asking.
    const extraAttached = this.attachments.filter((a) => a.kind === "path" && a.full).map((a) => String(a.full).toLowerCase());
    if (!coordinate) for (const full of extraAttached) this.tools.attached.add(full);
    if (active) {
      for (const full of extraAttached) active.tools.attached.add(full);
      // Busy: it goes with the next step, with what the box's chips hold (the selection, or the open file), as it
      // would have when idle; the selection from the editor's menu too.
      const editor = message.editor ?? vscode.window.activeTextEditor;
      let picked = message.picked ?? null;
      if (!picked && editor && editor.document.uri.scheme === "file") {
        if (message.editor || message.selection) picked = this.selectionBlock(editor);
        else if (message.file) { const shown = this.tools.shown(editor.document.uri.fsPath); picked = { block: CONTEXT.openFile(shown), chip: path.basename(shown) }; }
      }
      const going = [...(picked ? [picked] : []), ...attached];
      const keptSteer = this.attachments.filter((a) => a.kind !== "image" && !a.visual);
      // Kept with it, never sent: if it doesn't go (a Stop, a failure, taken back), this goes back in this chat's box.
      const restore = {
        typed: String(message.text || "").trim(),
        dropped: picked && !picked.paste ? [`the open file ${picked.chip}`] : [],
        attachments: [...(picked?.paste ? [{ ...picked.paste, id: attachmentId() }] : []), ...keptSteer],
        chatId: chat.id,
        kept: keptSteer,
        recipient: this.steerRecipient(chat),
      };
      active.engine.steer(text, { ...(going.length ? { context: going.map((part) => part.block).join("\n\n"), chips: going.map((part) => part.chip) } : {}),
        restore: [restore] });
      this.attachments = images;
      this.post();
      return true;
    }
    // No model chosen anywhere: the best Tool model by its name, as the guided setup would choose (never a lite one first).
    if (!chat.model && !this.settings().model && this.models[0]) chat.model = this.recipientModel(chat, this.settings());
    if (coordinate && this.onAssistModel(chat)) {
      if (!message.draftId) this.view?.webview.postMessage({ type: "restore", text: restoreText() });
      vscode.window.showInformationMessage("Select a Tool model before coordinating edits.");
      return;
    }
    // If Brain is enabled on a new gateway endpoint, confirm once interactively before starting.
    if (this.brainService?.enabled && this.brainService.endpoint && !this.brainService.hasEndpointConsent()) {
      await this.brainService.ensureEndpointConsent(true);
    }
    const { parts, scratch } = this.turnContextPrefix(chat);
    const chips = Array.isArray(message.extraChips) ? [...message.extraChips] : [];
    const sharedStart = parts.length;
    const editor = message.editor ?? vscode.window.activeTextEditor;
    const fileEditor = editor && editor.document.uri.scheme === "file" ? editor : null;
    const picked = message.picked ?? (fileEditor && message.selection ? this.selectionBlock(fileEditor) : null);
    if (picked) {
      parts.push(picked.block);
      chips.push(picked.chip);
    } else if (fileEditor && message.file) {
      const shown = this.tools.shown(fileEditor.document.uri.fsPath);
      parts.push(CONTEXT.openFile(shown));
      chips.push(path.basename(shown));
    }
    for (const part of attached) { parts.push(part.block); chips.push(part.chip); }
    const context = parts.join("\n\n");
    const coordinationContext = coordinate ? parts.slice(sharedStart).join("\n\n") : "";
    if (coordinate && !coordination.fits(text, coordinationContext)) {
      if (!message.draftId) this.view?.webview.postMessage({ type: "restore", text: restoreText() });
      vscode.window.showInformationMessage(coordination.tooLarge);
      return;
    }
    const run = this.beginRun(chat, { readOnly: !!message.readOnlyTurn, extraAttached });
    if (!run) {
      const typed = restoreText();
      if (typed) this.view?.webview.postMessage({ type: "restore", text: typed });
      return;
    }
    if (message.composer) run.recipient = { model: this.recipientModel(chat, this.settings()),
      endpoint: String(solderSettings().get("endpoint", "") || "") };
    if (coordinate) for (const full of extraAttached) this.tools.attached.add(full);
    chat.notes = [];
    const kept = this.attachments.filter(a => !a.visual);
    const visualFrame = inspection ? visual?.start(run) : undefined;
    this.attachments = [];
    this.errors.delete(chat.id);
    run.completion = this.executeRun(run, () => run.engine.ask(chat, text, { context, chips, attachments: kept,
      ...(coordinate ? { coordinate, coordinationContext } : {}),
      ...(route === "direct" ? { direct: true } : {}),
      ...(scratch ? { scratch } : {}),
      ...(message.typed ? { typed: String(message.typed) } : {}),
      ...(message.readOnlyTurn ? { readOnlyTurn: true } : {}),
      ...(message.turnEffort ? { effort: String(message.turnEffort) } : {}),
      visualFrame,
      images: images.filter(a => !a.visual).map((a) => ({ file: a.file, name: a.name, mime: a.mime, width: a.width, height: a.height })) })).catch(() => {});
    return true;
  }

  /** The selected text as context for the model, and its chip ("cart.js:12–18"), or null with nothing selected. @param {vscode.TextEditor} editor */
  selectionBlock(editor) {
    if (!editor || editor.selection.isEmpty || editor.document.uri.scheme !== "file") return null;
    this.useChat(this.chat);
    // As the tools name paths (relative to the working folder, or in full), so the model can use it as it's given.
    const shown = this.tools.shown(editor.document.uri.fsPath);
    const first = editor.selection.start.line + 1;
    const last = editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1);
    let selected = editor.document.getText(editor.selection);
    if (selected.length > MAX_SELECTION_CHARS) selected = selected.slice(0, MAX_SELECTION_CHARS) + CONTEXT.cutShort;
    const fence = selected.includes("```") ? "````" : "```";
    const chip = `${path.basename(shown)}:${first}–${last}`;
    // `paste`: the same text as an attachment, to give back for review if a message sent while busy never goes.
    return { block: CONTEXT.selected(shown, first, last, editor.document.languageId, selected, fence), chip,
      paste: { kind: "paste", name: "Selection · " + chip, lines: selected.split("\n").length + 1, text: `${shown}:${first}–${last}\n${selected}` } };
  }

  /** Pick the chat's working folder (in the workspace, or added to it). */
  async chooseFolder() {
    if (!(await this.showChat())) return;
    const root = this.tools.root();
    if (!root) { vscode.window.showWarningMessage("Solder: open a folder first."); return; }
    const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      defaultUri: vscode.Uri.file(this.tools.base()), openLabel: "Work in this folder", title: "Solder: the folder you're working in" });
    if (picked?.[0]) await this.setFolder(picked[0].fsPath);
  }

  /**
   * The working folder: relative paths and searches start there. One outside the workspace can be added to it, as
   * VS Code's File → Add Folder to Workspace does. @param {string} full "" for the whole workspace
   * @param {{kind: "newProject" | "open", folder: string, id?: string} | null} [pending] handoff if VS Code restarts the extension host
   */
  async setFolder(full, pending = null) {
    const chat = this.chat; // the chat asked about, whichever is open once the question below is answered
    const root = this.tools.root();
    let folder = "";
    if (full && root) {
      if (!this.tools.rootOf(full)) {
        if (this.runs.size > 0) {
          vscode.window.showInformationMessage("Solder is working in another chat: wait for it to finish before adding a folder to the workspace.");
          return;
        }
        const name = path.basename(full) || full;
        const pick = await vscode.window.showInformationMessage(`"${name}" isn't in this window's workspace. Add it, so Solder can work there?`,
          { modal: true, detail: "It's added as another folder of the workspace, as File → Add Folder to Workspace does. Save the workspace (File → Save Workspace As…) to open it this way again." },
          "Add to workspace");
        if (pick !== "Add to workspace") return;
        const reqId = pending ? await this.savePendingChat(pending) : "";
        const count = vscode.workspace.workspaceFolders?.length ?? 0;
        // Watched for, not waited on as an event: in a real VS Code the change event didn't always come.
        const asked = vscode.workspace.updateWorkspaceFolders(count, 0, { uri: vscode.Uri.file(full) });
        for (let waited = 0; asked && !this.tools.rootOf(full) && waited < 10_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
        if (reqId) await this.clearPendingChat(reqId);
        if (!asked || !this.tools.rootOf(full)) {
          vscode.window.showWarningMessage("Solder: VS Code didn't add that folder to the workspace. Try File → Add Folder to Workspace.");
          return;
        }
      }
      // In the main folder: relative to it. In another workspace folder: its full path. So too for a chat made in
      // another window whose main folder isn't this one's: it reads a relative folder against its own (folderOf).
      folder = this.relativeOrFull(full, chat);
    }
    if ((chat.folder || "") !== folder) {
      this.forgetGrants(chat.id);
      const run = this.runs?.get(chat.id);
      if (run) {
        run.testsMoved = true;
        run.engine?.withdrawExecution?.();
      }
    }
    chat.folder = folder;
    // A running task keeps its own snapshotted WorkspaceTools: the new folder applies from its next message.
    if (this.chat === chat) this.useChat(chat);
    this.post();
    await this.store.save(chat);
  }

  /** What support needs to know, with nothing private: versions, the shape of the settings, the recent log. */
  diagnostics() {
    const config = solderSettings();
    const active = this.runs?.get(this.chat.id);
    const settings = this.settings(active?.tools);
    const docs = this.tools.docsState();
    const skills = this.tools.skills();
    let backups = 0;
    try { backups = this.tools.pruneBackups(Infinity).bytes; } catch { /* none */ }
    const detected = this.cacheDiscount?.state ? `${this.cacheDiscount.state.value} (${this.cacheDiscount.state.how})` : "not measured yet";
    const discountShare = this.cacheDiscount?.state?.value === "on" && Number.isFinite(this.cacheDiscount.state.share)
      ? this.cacheDiscount.state.share : null;
    const liveSystem = systemPrompt(this.promptContext());
    const enabled = this.testPermissions && (active ? this.testsOffered(active) : this.testProgram(this.toolsFor(this.chat)));
    const commands = active ? this.commandsOffered(active) : this.commandsEnabled(this.toolsFor(this.chat));
    const effective = pinnedPrefixOf(this.chat, liveSystem, { ...settings, testRunner: !!enabled, runEnabled: commands });
    const term = this.terminalShellStatus();
    const lastTerm = this.lastTerminal
      ? `${typeof this.lastTerminal.exitCode === "number" ? `exit ${this.lastTerminal.exitCode}` : "done"}, ${this.lastTerminal.lines} lines`
      : "none yet";
    return [
      `Solder ${this.context.extension?.packageJSON?.version ?? ""} · VS Code ${vscode.version} · ${process.platform} ${process.arch} · node ${process.versions.node}`,
      `Organization policy: ${policy.error ? "couldn't be read" : policy.names.length ? policy.names.join(", ") : "none"}` +
        (policy.problems.length ? ` · not used: ${policy.problems.join("; ")}` : ""),
      `Endpoint set: ${config.get("endpoint", "") ? "yes" : "no"} · key saved: ${this._key ? "yes" : "no"} · models listed: ${this.models.length}` +
        (this.modelsProblem ? ` · models problem: ${this.modelsProblem === "setup" ? "not set up" : this.modelsProblem}` : ""),
      `Model: ${this.chat.model || config.get("model", "") || "(none)"} · effort: ${effortOf(this.chat.effort || config.get("effort", "low"))} · compact at: ${settings.compactAt} · max rounds: ${settings.maxRounds || "unlimited"}`,
      `Prompt caching: ${settings.promptCaching} (active: ${settings.cacheDiscount ?? "off"}${effective.pinned ? " · prefix pinned" : ""}${discountShare ? ` · ~${Math.round(discountShare * 100)}% off` : ""} · detected: ${detected})`,
      `Terminal: ${term.open} open (${term.withIntegration} with shell integration) · last capture: ${lastTerm}`,
      `Problems checks after saves: ${this.tools.diagnosticsTimes()}`,
      `Docs: ${docs.folders} folder(s), ${docs.indexed} files indexed${docs.active ? ", indexing" : ""}${docs.available ? "" : ", no SQLite"} · backups: ${(backups / 1024 ** 2).toFixed(1)} MB`,
      `Skills: ${this.tools.skillsFolders().length} folder(s), ${skills.length} found, ${this.skillsOffered(this.projectOf(this.chat)?.path || "").length} offered, ${offNames(config.get("skillsOff", [])).length} switched off` +
        (skills.some((skill) => skill.problem) ? `, ${skills.filter((skill) => skill.problem).length} with a problem` : ""),
      `This chat: ${this.chat.messages.length} messages, ${this.chat.usage.tokens} tokens, token ratio ${(this.chat.tokenRatio || 1).toFixed(2)}${this.chat.compaction ? ", compacted" : ""}`,
      "",
      // Numbers only, by kind: what the chat's tokens carried, so the biggest cost is plain.
      ...tokenReport(this.chat, effective.system, effective.tools, { cacheDiscount: settings.cacheDiscount, discountShare,
        imageUrl: image => this.runs.get(this.chat.id)?.visual?.urls.get(image) ?? null }),
      "",
      "Recent log:",
      ...this.log.recent(200),
    ].join("\n");
  }

  /** @param {string} id a call's id */
  change(id) {
    return this.chat.messages.find((/** @type {any} */ m) => m.role === "tool" && m.tool_call_id === id)?.meta?.change ?? null;
  }

  /** Expand not-yet-undone change record(s) recorded on a direct tool call or a delegated edit subagent step. @param {any} message */
  messageChanges(message) {
    if (!message || message.role !== "tool" || !message.meta || message.meta.undone) return [];
    if (Array.isArray(message.meta.changes)) {
      return message.meta.changes
        .filter((/** @type {any} */ c) => c && c.path && !c.undone)
        .map((/** @type {any} */ c) => ({
          change: c,
          summary: c.summary || c.shown || message.meta.summary,
          markUndone: () => {
            c.undone = true;
            if (message.meta.changes.every((/** @type {any} */ entry) => !entry?.path || entry.undone)) message.meta.undone = true;
          },
        }));
    }
    if (message.meta.change?.path) {
      return [{ change: message.meta.change, summary: message.meta.summary, markUndone: () => { message.meta.undone = true; } }];
    }
    return [];
  }

  /** Recheck after confirmation and any wait for the first file lock. @param {any} message */
  undoGuard(message) {
    const chat = this.chat;
    return () => {
      if (this.chat === chat && !this.isChatBusy(chat.id) && this.syncChat() === "same" &&
          this.itemsKey() === message.itemsKey) return true;
      this.post();
      return false;
    };
  }

  /** @param {string} id @param {number} [at] @param {() => boolean} [current] */
  async undo(id, at, current = () => true) {
    const chat = this.chat;
    if (this.isChatBusy(chat.id)) { vscode.window.showInformationMessage("Solder is working in this chat: undo this once it's done, or press Stop first."); return; }
    const message = at === undefined ? chat.messages.find((/** @type {any} */ m) => m.role === "tool" && m.tool_call_id === id) : chat.messages[at];
    if (message?.role !== "tool" || message.tool_call_id !== id || message.meta?.undone) return;
    if (Array.isArray(message.meta?.changes)) {
      const items = this.messageChanges(message).reverse();
      if (items.length) await this.undoEntries(chat, items, "this subagent", current);
      return;
    }
    const change = message.meta?.change;
    if (!change) return;
    if (change.removed && change.uncertain && change.backup && fs.existsSync(change.path)) {
      const pick = await vscode.window.showWarningMessage("Removal was interrupted. Restore missing items from the backup to keep surviving files.", "Show backup");
      if (pick && current()) await this.tools.review(change);
      return;
    }
    const status = this.tools.undoStatus(change);
    const confirmed = status ? this.tools.undoStamp(change) : undefined;
    let force = false;
    if (status) {
      const reviewable = !change.folder && !change.moved && !change.copied && !change.removed;
      const detail = status === "signed"
        ? `Only its Authenticode signature changed since this step. Undoing will ${change.created ? "move the file to the Recycle Bin" : "restore the copy from before this step"}.`
        : status === "exists"
          ? `Something already exists at ${change.moved ? change.fromShown : change.shown}. Undoing will replace it (moving the existing copy to the Recycle Bin).`
          : `${change.shown} has changed since this step (later edits or turns will be overwritten). ${change.created || change.copied ? "Undoing will move it to the Recycle Bin." : "You can press Ctrl+Z in the editor afterwards if you change your mind."}`;
      const buttons = reviewable ? ["Undo anyway", "Review diff"] : ["Undo anyway"];
      const pick = await vscode.window.showWarningMessage(`Undo ${change.shown}?`, { modal: true, detail }, ...buttons);
      if (pick === "Review diff") { if (current()) await this.tools.review(change); return; }
      if (pick !== "Undo anyway" || this.isChatBusy(chat.id)) return;
      force = true;
    }
    const locks = this.tools.undoLocks(change);
    const applied = await undoLocked(this, chat, change, locks, current, async () => {
      if (!current()) return false;
      await this.tools.undo(change, { force, confirmed });
      return true;
    });
    if (applied === false) return;
    if (change.path) this.preview.onFileChanged(change.path, { bySolder: false }).catch(() => {});
    message.meta.undone = true;
    this._itemsGen++;
    // The model is told with your next message, so it doesn't build on a change that's gone.
    chat.notes = [...(chat.notes || []), CONTEXT.undid(change.shown, message.meta.summary)];
    this.post();
    await this.store.save(chat);
  }

  /** A task's messages: from the message that began it (at `start`) up to the next one you typed. @param {number} start */
  taskMessages(start) {
    const messages = this.chat.messages;
    let end = start + 1;
    while (end < messages.length && !(messages[end].role === "user" && !messages[end].meta?.resume)) end++;
    return messages.slice(start, end);
  }

  /**
   * Undo everything a task changed, newest first (so each file goes back through the states it went through), after
   * asking. Files changed since the task (signed, edited by hand, or edited in later turns) are called out in the
   * warning so you can choose to overwrite them anyway or undo only the unchanged files.
   * @param {number} start the index of the message that began the task
   * @param {() => boolean} [current]
   */
  async undoTask(start, current = () => true) {
    const chat = this.chat;
    if (this.isChatBusy(chat.id)) { vscode.window.showInformationMessage("Solder is working in this chat: undo a task's changes once it's done, or press Stop first."); return; }
    const first = chat.messages[start];
    if (!first || first.role !== "user") return;
    const changed = this.taskMessages(start).flatMap((/** @type {any} */ m) => this.messageChanges(m)).reverse();
    if (!changed.length) return;
    await this.undoEntries(chat, changed, "this task", current);
  }

  /** Prompt once for a newest-first batch of change entries (a task or a multi-file edit subagent) and unwind under `pathLock`.
   *  @param {any} chat @param {Array<{change: any, summary: string, markUndone: () => void}>} changed @param {string} scopeLabel
   *  @param {() => boolean} [current] */
  async undoEntries(chat, changed, scopeLabel, current = () => true) {
    // Include earlier uncertain saves in the decision even when a newer edit is clean.
    /** @type {Map<string, {shown: string, status: "" | "signed" | "changed" | "exists"}>} */
    const perFile = new Map();
    const conflicts = new Map();
    for (const item of changed) {
      const c = item.change;
      const key = path.resolve(c.path).toLowerCase();
      if (!perFile.has(key) || c.uncertain) {
        const status = this.tools.undoStatus(c);
        perFile.set(key, { shown: c.shown, status });
        if (status) conflicts.set(c, this.tools.undoStamp(c));
      }
    }
    const entries = [...perFile.entries()];
    const altered = entries.filter(([, info]) => info.status !== "");
    const unchangedKeys = new Set(entries.filter(([, info]) => info.status === "").map(([key]) => key));
    const lines = entries.map(([, info]) => {
      if (info.status === "signed") return `${info.shown} (signed since)`;
      if (info.status === "exists") return `${info.shown} (target exists)`;
      if (info.status === "changed") return `${info.shown} (changed since — later edits will be overwritten)`;
      return info.shown;
    });
    const listText = lines.slice(0, 12).join("\n") + (lines.length > 12 ? `\nand ${lines.length - 12} more` : "");
    let force = false;
    let queue = changed;
    const noun = changed.length === 1 ? "1 change" : `all ${changed.length} changes`;
    if (!altered.length) {
      const pick = await vscode.window.showWarningMessage(`Undo ${noun} ${scopeLabel} made?`,
        { modal: true, detail: listText }, "Undo all");
      if (pick !== "Undo all") return;
    } else {
      const detail = `Some files changed since ${scopeLabel} (undoing them overwrites later edits or signing):\n\n${listText}`;
      const buttons = unchangedKeys.size ? ["Undo all anyway", "Undo unchanged only"] : ["Undo all anyway"];
      const pick = await vscode.window.showWarningMessage(`Undo ${noun} ${scopeLabel} made?`,
        { modal: true, detail }, ...buttons);
      if (pick === "Undo all anyway") force = true;
      else if (pick === "Undo unchanged only") queue = changed.filter((item) => unchangedKeys.has(path.resolve(item.change.path).toLowerCase()));
      else return;
    }
    if (this.isChatBusy(chat.id)) return;
    let done = 0;
    let problem = "";
    const unwound = new Set();
    for (const item of queue) {
      const change = item.change;
      const locks = this.tools.undoLocks(change);
      const touched = locks.some((p) => unwound.has(path.resolve(p).toLowerCase()));
      try {
        const applied = await undoLocked(this, chat, change, locks, current, async () => {
          // Once this batch has started, finish recording its changes on the source chat.
          if (!done && !current()) return false;
          // A later move or create may just have restored this path. In that
          // case recheck the recorded result, never force a new mismatch.
          let confirmed = force && !touched ? conflicts.get(change) : undefined;
          if (force && touched && change.uncertain && change.after && !this.tools.undoStatus({ ...change, uncertain: false })) {
            confirmed = this.tools.undoStamp(change);
          }
          await this.tools.undo(change, { force: confirmed !== undefined, confirmed });
          return true;
        });
        if (applied === false) {
          if (!done) return;
          problem = "Undo cancelled.";
          break;
        }
      } catch (error) { problem = error instanceof Error ? error.message : String(error); break; }
      for (const p of locks) unwound.add(path.resolve(p).toLowerCase());
      if (change?.path) this.preview.onFileChanged(change.path, { bySolder: false }).catch(() => {});
      item.markUndone();
      // The model is told with your next message, so it doesn't build on changes that are gone.
      chat.notes = [...(chat.notes || []), CONTEXT.undid(change.shown, item.summary)];
      done++;
    }
    if (done) this._itemsGen++;
    this.post();
    await this.store.save(chat);
    if (problem) vscode.window.showWarningMessage(`Solder undid ${done} of ${queue.length} changes, then stopped: ${problem}`);
  }

  /**
   * Review everything a task changed, in one place: a diff a file, each from before the task's first change to it to
   * the file as it is now (so what you or a later task changed since shows too). Changes already undone are left out.
   * @param {number} start the index of the message that began the task
   */
  async reviewTask(start) {
    const first = this.chat.messages[start];
    if (!first || first.role !== "user") return;
    const changes = this.taskMessages(start).flatMap((/** @type {any} */ m) => this.messageChanges(m)).map((item) => item.change);
    const entries = netChanges(changes);
    if (!entries.length) { vscode.window.showInformationMessage("Solder: this task left nothing changed."); return; }
    try {
      const { opened, notes } = await this.tools.reviewAll(entries, `Solder: ${this.chat.title} (before ↔ now)`);
      if (notes.length) {
        const shown = notes.slice(0, 8).join("; ") + (notes.length > 8 ? `; and ${notes.length - 8} more` : "");
        vscode.window.showInformationMessage(opened ? `Solder: also in this task: ${shown}.` : `Solder: nothing to show side by side. ${shown}.`);
      }
    } catch (error) {
      vscode.window.showWarningMessage(`Solder: couldn't open the changes. ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** @param {string} file @param {number} [line] @param {number} [column] @param {number} [endLine] @param {number} [endColumn] */
  async openFile(file, line, column, endLine, endColumn) {
    let parsed;
    try { parsed = parseChatFileRef(file, { line, column, endLine, endColumn }); }
    catch { vscode.window.showWarningMessage(`Solder: couldn't open ${file}.`); return; }
    let target;
    try { target = this.shownChatPath(parsed.path, parsed); }
    catch { vscode.window.showWarningMessage(`Solder: couldn't open ${parsed.path}.`); return; }
    if (!fs.existsSync(target.full)) {
      vscode.window.showWarningMessage(`Solder: couldn't find ${parsed.path}.`);
      return;
    }
    try {
      const document = await vscode.workspace.openTextDocument(target.uri);
      const startLine = Math.max(0, (parsed.line || 1) - 1);
      const startCol = Math.max(0, (parsed.column || 1) - 1);
      const start = new vscode.Position(startLine, startCol);
      let end = start;
      if (parsed.endLine && parsed.endLine >= (parsed.line || 1)) {
        const endLineIdx = Math.max(0, parsed.endLine - 1);
        if (parsed.endColumn) {
          end = new vscode.Position(endLineIdx, Math.max(0, parsed.endColumn - 1));
        } else if (parsed.endLine > (parsed.line || 1) && typeof document.lineCount === "number" && document.lineCount > 0 && typeof document.lineAt === "function") {
          const clamped = Math.min(document.lineCount - 1, endLineIdx);
          end = new vscode.Position(clamped, document.lineAt(clamped).text.length);
        } else if (parsed.endLine > (parsed.line || 1)) {
          end = new vscode.Position(endLineIdx, 0);
        }
      }
      await vscode.window.showTextDocument(document, { selection: new vscode.Range(start, end), preview: true });
    } catch {
      vscode.window.showWarningMessage(`Solder: couldn't open ${parsed.path}.`);
    }
  }

  /**
   * The right-click menu on a file's name in an answer: copy the name as shown, copy its full path, open it, show
   * it in the file explorer, or save a copy elsewhere (handy for promoting a scratch draft into the workspace).
   * @param {string} action @param {string} given the path the link holds (a line may follow: a.js:12) @param {string} shown
   */
  async pathAction(action, given, shown) {
    if (action === "copy") { await vscode.env.clipboard.writeText(shown || given); return; }
    if (action === "open") return this.openFile(given);
    if (action !== "copyPath" && action !== "reveal" && action !== "saveAs" && action !== "preview") return;
    let parsed;
    try { parsed = parseChatFileRef(given); } catch { vscode.window.showWarningMessage(`Solder: ${given} isn't a path that can be used here.`); return; }
    let target;
    try { target = this.shownChatPath(parsed.path, parsed); } catch { vscode.window.showWarningMessage(`Solder: ${parsed.path} isn't a path that can be used here.`); return; }
    if (action === "copyPath") { await vscode.env.clipboard.writeText(target.full); return; }
    if (!fs.existsSync(target.full)) { vscode.window.showWarningMessage(`Solder: couldn't find ${parsed.path}.`); return; }
    if (action === "preview") {
      if (!target.inside && !target.scratch && !this.tools.inScratch(target.full)) {
        vscode.window.showWarningMessage("Solder only previews files inside the workspace or scratch folder.");
        return;
      }
      const ok = await this.openPreviewFile(target.full, { focus: true });
      if (!ok) vscode.window.showWarningMessage(`Solder: couldn't preview ${parsed.path}.`);
      return;
    }
    if (action === "reveal") { await vscode.commands.executeCommand("revealFileInOS", target.uri); return; }
    try { if (!fs.statSync(target.full).isFile()) { vscode.window.showWarningMessage(`Solder: ${parsed.path} isn't a file.`); return; } }
    catch { vscode.window.showWarningMessage(`Solder: couldn't read ${parsed.path}.`); return; }
    const base = this.chatFolderPath(this.chat) || this.tools.base() || path.dirname(target.full);
    const dest = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(base, path.basename(target.full))),
      saveLabel: "Save copy",
    });
    if (!dest) return;
    try {
      // Prefer any live open VS Code buffer (so unsaved edits in a scratch file go along), else copy raw file bytes.
      const openDoc = (vscode.workspace.textDocuments || []).find((d) => d.uri.scheme === "file"
        && path.resolve(d.uri.fsPath).toLowerCase() === path.resolve(target.full).toLowerCase());
      const bytes = openDoc ? Buffer.from(openDoc.getText(), "utf8") : await fs.promises.readFile(target.full);
      await vscode.workspace.fs.writeFile(dest, bytes);
      vscode.window.setStatusBarMessage(`Solder: saved ${path.basename(dest.fsPath)}`, 3000);
    } catch (error) {
      vscode.window.showWarningMessage(`Solder couldn't save ${path.basename(dest.fsPath)}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /**
   * A path in the chat that's shown, as its own folder resolves it: while a task runs in another chat, the tools keep
   * that task's folder, so the shown chat's is used for this one path and the task's put straight back (nothing runs
   * in between: resolving doesn't wait). When the path isn't in the workspace, also checks the shown chat's scratch
   * folder so clickable references like `scratch/probe.js` or `probe.js` open directly.
   * @param {string} file @param {{path: string}} [parsed]
   */
  shownChatPath(file, parsed = undefined) {
    const ref = parsed || parseChatFileRef(file);
    this.useChat(this.chat);
    const roots = typeof this.tools?.roots === "function" ? this.tools.roots() : [];
    const mapped = mapUncToMappedRoot(ref.path, roots);
    const target = this.tools.resolve(mapped);
    if (fs.existsSync(target.full)) return target;
    const scratch = this.chat?.id ? this.tools.scratchPath(this.chat.id) : "";
    if (!scratch || !fs.existsSync(scratch)) return target;
    const raw = String(ref.path ?? "").trim().replace(/^["']|["']$/g, "");
    if (!raw || path.isAbsolute(raw)) return target;
    const norm = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    /** @type {string[]} */
    const candidates = [];
    const prefixed = /^scratch\/(.+)$/i.exec(norm);
    if (prefixed) {
      const rest = prefixed[1];
      const idPrefix = `${this.chat.id}/`;
      if (rest.toLowerCase().startsWith(idPrefix.toLowerCase())) candidates.push(rest.slice(idPrefix.length));
      candidates.push(rest);
    } else {
      candidates.push(norm);
    }
    const realScratch = realPath(scratch);
    for (const rel of candidates) {
      const full = path.resolve(scratch, rel);
      if (!within(full, scratch) || !within(realPath(full), realScratch)) continue;
      if (fs.existsSync(full)) return { uri: vscode.Uri.file(full), full, inside: false, scratch: true, shown: `scratch/${rel}` };
    }
    return target;
  }

  // ------------------------------------------------------------------- posting --

  /** Whether the user is away from Solder (VS Code unfocused or Solder's side bar hidden). */
  isAwayForNotify() {
    return vscode.window.state?.focused === false || this.view?.visible === false;
  }

  /**
   * Show a VS Code notification when a reply finishes, fails, or pauses for approval/answer while away (and enabled).
   * @param {"approval" | "ask" | "done" | "error"} kind @param {string} chatId @param {string} title @param {string} [detail]
   */
  notifyAway(kind, chatId, title, detail = "") {
    if (!notifyWhenAway() || !this.isAwayForNotify()) return;
    const name = title || "a chat";
    const text = kind === "ask" ? `Solder is waiting for your answer in "${name}".`
      : kind === "approval" ? `Solder is waiting for your approval in "${name}".`
      : kind === "error" ? `Solder hit a problem in "${name}"${detail ? `: ${detail}` : ""}.`
      : detail ? `Solder ${detail} in "${name}".` : `Solder finished in "${name}".`;
    const show = kind === "error" ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    Promise.resolve(show(text, "Open Solder")).then((pick) => {
      if (!pick) return;
      return Promise.all([
        Promise.resolve(vscode.commands.executeCommand("solder.focus")),
        chatId && chatId !== this.chat.id ? this.onMessage({ type: "open", id: chatId }) : this.showChat(),
      ]);
    }).catch(() => { /* a notification is a convenience: failing to show or follow it changes nothing */ });
  }

  /** Whether at least one interactive task is running in a chat other than the one shown. */
  awayBusy() {
    return this.runs.values().some((r) => r.interactive !== false && r.id !== this.chat?.id);
  }

  /** Summary of other active interactive chats (prioritizing approval waits), else the newest background completion. */
  elsewhere() {
    const others = this.runs.values().filter((r) => r.interactive !== false && r.id !== this.chat?.id);
    if (others.length) {
      const waiting = others.filter((r) => r.approvals.length > 0);
      const focus = waiting[0] || others[0];
      const waitingAsk = waiting.length > 0 && focus.approvals.some((/** @type {any} */ a) => a.kind === asks.ASK_TOOL_NAME || a.name === asks.ASK_TOOL_NAME);
      return {
        id: focus.id,
        title: focus.chat?.title || "another chat",
        waiting: waiting.length > 0,
        ...(waitingAsk ? { waitingKind: "ask" } : {}),
        count: others.length,
        waitingCount: waiting.length,
      };
    }
    while (this.awayDone.length && this.awayDone[0].id === this.chat?.id) this.awayDone.shift();
    const done = this.awayDone[0];
    if (done) {
      const problem = this.errors.get(done.id)?.message || "";
      return { id: done.id, title: done.title || "another chat", done: true, problem, count: this.awayDone.length };
    }
    return null;
  }

  /** Save a rendered code block to a file picked via VS Code's native Save dialog. @param {string} text @param {string} lang */
  async saveCode(text, lang) {
    const body = String(text ?? "");
    if (!body) return;
    const ext = CODE_EXT[String(lang || "").trim().toLowerCase()] || ".txt";
    const base = this.chatFolderPath(this.chat) || this.tools.base() || os.homedir();
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(base, `snippet${ext}`)),
      saveLabel: "Save code",
    });
    if (!uri) return;
    try {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(body, "utf8"));
      vscode.window.setStatusBarMessage(`Solder: saved ${path.basename(uri.fsPath)}`, 3000);
    } catch (error) {
      vscode.window.showWarningMessage(`Solder couldn't save ${path.basename(uri.fsPath)}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Every scoped chat in this window (projects + this window's own), newest first, uncapped (for search). */
  allScopedChats() {
    const chats = [
      ...this.store.all().filter((item) => item.project && this.projects.has(item.project)).map((item) => ({ ...item, project: projectKey(item.project) })),
      ...this.store.list().filter((item) => !(item.project && this.projects.has(item.project))).map((item) => ({ ...item, project: "" })),
    ];
    this.trackDraft(this.chat);
    for (const chat of this.draftChats?.values() || []) {
      if (chat.messages.length || !this.hasDraft(chat.id)) { this.draftChats?.delete(chat.id); continue; }
      if (chats.some(item => item.id === chat.id)) continue;
      chats.push({ id: chat.id, updated: chat.updated, title: "Draft · " + chat.title, draft: true, pinned: !!chat.pinned, archived: false,
        project: chat.project && this.projects.has(chat.project) ? projectKey(chat.project) : "" });
    }
    return chats.sort((a, b) => b.updated - a.updated);
  }

  /** All chats visible in this window's chat menu (projects + this window's own), newest first, capped for the dropdown. */
  scopedChats() {
    return chatList(this.allScopedChats());
  }

  /** Status dot for a chat in the dropdown: working, waiting for answer/approval, or finished/failed while away. @param {string} id */
  chatDot(id) {
    const run = this.runs.get(id);
    if (run) {
      if (run.approvals.length > 0) {
        return run.approvals.some((/** @type {any} */ a) => a.kind === asks.ASK_TOOL_NAME || a.name === asks.ASK_TOOL_NAME)
          ? "waiting-ask" : "waiting";
      }
      return "busy";
    }
    return this.unreadChats.get(id) || "";
  }

  /** Deliver one tool step's truncated output on demand when expanded in the webview (keeps `post()` payloads lean). @param {string} id */
  sendStepOutput(id) {
    if (!id || !this.view) return;
    const messages = this.chat.messages;
    let output = "";
    let outRev = "";
    const activeRun = this.runs.get(this.chat.id);
    if (activeRun) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === "tool" && (m.meta?.testStep || m.tool_call_id) === id) break;
        if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
          const call = m.tool_calls.find((/** @type {any} */ c) => c.id === id && c.function?.name === "run");
          if (call) {
            const meta = callMetaOf(call);
            const card = activeRun.approvals?.find((/** @type {any} */ a) => a.name === "run" && a.callId === id);
            const baseDir = activeRun.tools?.base?.() || this.tools?.base?.() || "";
            const cwd = card?.cwd || (meta.cwd && baseDir ? path.resolve(baseDir, meta.cwd) : baseDir || meta.cwd || "");
            const command = card?.command || meta.command || "";
            const runLive = activeRun.steps?.get(id)?.status === "running" ? activeRun.steps.get(id) : null;
            const running = !!(runLive || activeRun.running === id);
            const repeat = running && !!(runLive ? runLive.repeat : activeRun.runningRepeat);
            const runState = running ? "running" : card ? "approval" : activeRun.queuedCommand === id ? "folder" : "queued";
            if (command) {
              output = (repeat ? "Command request · remembered command" : "Command request")
                + (cwd ? "\nWorking folder\n" + cwd : "")
                + "\nCommand\n" + command;
              outRev = `r:${runState}:${repeat ? 1 : 0}`;
            }
          }
          break;
        }
      }
    }
    if (!output) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === "tool" && (m.meta?.testStep || m.tool_call_id) === id) {
          const meta = m.meta || {};
          const invocation = meta.invocation;
          // What was asked for, where, and whether a remembered approval stood in for a card. Not proof that it ran.
          const kind = invocation?.kind === "run" ? "Command request" : "Test request";
          const detail = invocation ? (invocation.repeat ? kind + " · remembered command" : kind)
            + "\nWorking folder\n" + invocation.cwd + "\nCommand\n" + invocation.command + "\n\n" : "";
          const text = detail + String(m.content || "");
          output = (meta.name === "delegate" || meta.name === "run") ? text
            : text.length > SHOWN_OUTPUT_CHARS ? text.slice(0, SHOWN_OUTPUT_CHARS) + "\n…" : text;
          outRev = `c:${i}:${String(m.content || "").length}:${meta.failed ? 1 : 0}:${String(meta.summary || "")}`;
          break;
        }
      }
    }
    if (!output) {
      const sub = activeRun?.subagents?.get(id);
      const live = activeRun?.steps?.get(id);
      if (sub?.output) {
        output = sub.output;
        outRev = `s:${sub.failed ? 1 : 0}:${String(sub.output).length}:${String(sub.label || "")}`;
      } else if (live?.status === "done" && live.output) {
        output = live.output;
        outRev = `p:${live.failed ? 1 : 0}:${String(live.output).length}:${String(live.summary || "")}`;
      }
    }
    this.view.webview.postMessage({ type: "stepOutput", chatId: this.chat.id, id, output, ...(outRev ? { outRev } : {}) });
  }

  /** Lightweight fingerprint for `this.items()` so unchanged composer/menu updates skip rebuilding and IPC-sending the transcript. */
  itemsKey(chat = this.chat) {
    const msgs = chat.messages;
    // A title-only save can adopt a peer's same-size transcript in place.
    // Track the actual array without retaining a deleted chat's full history.
    if (this._itemsSource?.deref() !== msgs) {
      this._itemsSource = new WeakRef(msgs);
      this._itemsGen = (this._itemsGen || 0) + 1;
    }
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    const run = this.runs.get(chat.id);
    const lastLen = typeof last?.content === "string" ? last.content.length : 0;
    const lastCalls = Array.isArray(last?.tool_calls) ? last.tool_calls.length : 0;
    const runApprovals = run && run.approvals?.length ? run.approvals.map((/** @type {any} */ a) => a.callId || a.id).join(",") : "";
    const runSteps = run?.steps?.size
      ? [...run.steps.entries()].map(([id, s]) => `${id}:${s.status}:${s.failed ? 1 : 0}:${s.ms ?? ""}`).join(",")
      : "";
    return `${chat.id}|${this._itemsGen}|${this._itemsExtra}|${msgs.length}|${last?.role || ""}|${lastLen}|${lastCalls}|${chat.compaction?.through ?? -1}|${chat.compaction?.summary?.length ?? 0}|${run ? 1 : 0}|${run ? run.running : ""}|${run ? run.runningSince : 0}|${run ? run.queuedCommand || "" : ""}|${runApprovals}|${runSteps}|${chat.forkedFrom?.title || ""}`;
  }

  /** Coalesce synchronous and microtask bursts of per-step progress / end-of-batch tool messages into one panel post. */
  _schedulePost() {
    if (this._stepPostQueued) return;
    this._stepPostQueued = setImmediate(() => {
      this._stepPostQueued = null;
      this.post();
    });
  }

  /** Cancel any queued webview delta-coalescing timer. */
  _clearLiveTimer() {
    clearTimeout(this._liveTimer);
    this._liveTimer = null;
  }

  /** Forget the stream offset last sent to the webview (used on view mount, reload or chat switch). */
  _resetPostedLive() {
    this._livePostedChatId = "";
    this._livePostedLen = 0;
    this._dirtyLive = false;
    this._clearLiveTimer();
  }

  /** Clear one run's buffered streaming answer, resetting webview tracking when that run is open. @param {any} run */
  _resetRunLive(run) {
    run.live = "";
    if (this.chat?.id === run.id || this._livePostedChatId === run.id) this._resetPostedLive();
  }

  /**
   * The cards of this chat's own run only, so another chat's questions never show or get answered here. What each
   * would do, to decide on: a write's text, an edit's old and new text (the start of each), and whether Show diff can
   * open the file as it is beside the file as it would be; for tests and commands, the folder and exact command, and
   * for a command whether it can be remembered.
   * @param {any} chat
   */
  approvalCards(chat) {
    const run = this.runs.get(chat.id);
    return (run ? run.approvals : []).map((/** @type {any} */ a) => {
      if (a.kind === asks.ASK_TOOL_NAME || a.name === asks.ASK_TOOL_NAME) {
        return {
          id: a.id,
          chatId: chat.id,
          kind: asks.ASK_TOOL_NAME,
          name: asks.ASK_TOOL_NAME,
          callId: a.callId || "",
          index: a.index,
          total: a.total,
          question: a.question,
          mode: a.mode,
          options: Array.isArray(a.options) ? a.options : [],
          ...(typeof a.recommended === "number" ? { recommended: a.recommended } : {}),
        };
      }
      return {
        id: a.id, chatId: chat.id, name: String(a.name || ""), label: a.label, reason: a.reason,
        content: a.name === "write_file" ? String(a.args.content || "").slice(0, 2000) : "",
        ...(a.name === "run_tests" ? { command: a.command, cwd: a.cwd } : {}),
        ...(a.name === "run" ? { command: String(a.command || ""), cwd: String(a.cwd || ""), repeatable: true,
          ...(commandRunner.normalizeExplanation(a.explanation) ? { explanation: commandRunner.normalizeExplanation(a.explanation) } : {}) } : {}),
        ...(a.name === "edit_file" ? { removed: String(a.args.old_text ?? "").slice(0, 1200), added: String(a.args.new_text ?? "").slice(0, 1200),
          cut: String(a.args.old_text ?? "").length > 1200 || String(a.args.new_text ?? "").length > 1200 } : {}),
        diff: a.name === "edit_file" || a.name === "write_file",
      };
    });
  }

  post() {
    if (this._stepPostQueued) { clearImmediate(this._stepPostQueued); this._stepPostQueued = null; }
    this.updateStatusBar(); // the chat shown may have changed (opened, new, deleted): the bar is that chat's
    if (!this.view) return;
    if (this.view.visible === false) { this._dirtyPost = true; return; }
    this._dirtyPost = false;
    const chat = this.chat;
    const settings = this.settings();
    const current = this.recipientModel(chat, settings);
    const u = /** @type {any} */ (chat.usage);
    const cachedPct = u.prompt > 0 && u.cached > 0 ? Math.round(u.cached / u.prompt * 100) : 0;
    const discountShare = settings.cacheDiscount === "on" && this.cacheDiscount?.state?.value === "on" && Number.isFinite(this.cacheDiscount.state.share)
      ? this.cacheDiscount.state.share : 0;
    const cacheSaved = discountShare && u.cached > 0 ? Math.round(u.cached * discountShare) : 0;
    const compThrough = Number(chat.compaction?.through) || 0;
    if (this._postedChatId && this._postedChatId !== chat.id) this.noteView++;
    if (this._postedChatId !== chat.id || this._postedCompThrough !== compThrough) {
      this._postedChatId = chat.id;
      this._postedCompThrough = compThrough;
      this._itemsExtra = 0;
    }
    const key = this.itemsKey(chat);
    const sendItems = !this._postedItems || this._postedItems.view !== this.view || this._postedItems.key !== key;
    let itemsPayload = null;
    if (sendItems) {
      if (this._itemsCache.key !== key) this._itemsCache = { key, items: this.items(settings.automaticMemory).items };
      itemsPayload = visibleItemsSlice(this._itemsCache.items, this._itemsExtra);
      this._postedItems = { view: this.view, key, hidden: itemsPayload.hidden };
    }
    const run = this.runs.get(chat.id) ?? null;
    const itemsHidden = itemsPayload ? itemsPayload.hidden : (this._postedItems?.hidden ?? 0);
    return this.tryPost(this.view, {
      type: "state", composer: this.composerVersion(settings), brain: this.brainService?.headerState(),
      chat: { id: chat.id, title: chat.title, ...(itemsPayload ? { items: itemsPayload.slice } : {}), itemsHidden, itemsKey: key, tokens: chat.usage.tokens, freeTokens: chat.usage.assistTokens || 0, assistContext: u.assistContext || 0,
        context: u.context || 0, compactAt: settings.compactAt, cachedPct, cachedTokens: u.cached || 0, cacheSaved },
      // The title's dropdown: your projects' chats (whichever window they were started in), each marked with its
      // project, and this window's chats that are in none. The panel groups them.
      chats: this.scopedChats().map((item) => ({ ...item, dot: this.chatDot(item.id) })),
      project: chat.project && this.projects.has(chat.project) ? { path: chat.project, key: projectKey(chat.project), name: this.projectName(chat.project) } : null,
      // Your projects, for the dropdown's groups and the New chat menu.
      projectList: this.projects.paths().map((folder) => ({ path: folder, key: projectKey(folder), name: this.projectName(folder), missing: !!this.projectNames.get(projectKey(folder))?.missing })),
      projects: this.setup.view || this.settingsScreen.view ? null : this.projectsState(),
      // Assist models are tagged in the picker: free, slower, and no thinking level.
      models: (this.models.length || !current ? this.models : [{ id: current, name: current }]).map((m) => ({ ...m, assist: laneOf(m.id, settings) === "assist" })),
      assist: laneOf(current, settings) === "assist",
      modelsProblem: this.modelsProblem,
      model: current,
      // The default for new chats (and chats that haven't picked a model): marked in the picker, and set from it.
      defaultModel: String(settings.model || ""),
      effort: effortOf(settings.effortLocked ? settings.effort : chat.effort || settings.effort),
      locks: { model: settings.modelLocked, effort: settings.effortLocked, endpoint: policy.locked("endpoint") },
      busy: !!run,
      finishing: !!(run && run.finishing),
      turnStartedAt: run ? (run.startedAt || 0) : 0,
      statusStartedAt: run ? (run.statusStartedAt || run.startedAt || 0) : 0,
      draftReceipts: [...this.draftReceipts.values()],
      submitting: [...this.submitting],
      elsewhere: this.elsewhere(),
      folder: this.chat.folder || "",
      workspaceName: (vscode.workspace.workspaceFolders || []).map((folder) => folder.name).join(" + "),
      status: run ? run.status : "",
      statusUntil: run ? run.statusUntil || 0 : 0,
      statusKind: run ? run.statusKind || "" : "",
      live: run ? run.live : "",
      // Remembered tests and commands are counted apart, each with its own Forget.
      testGrants: this.testPermissions?.count(chat.id) || 0,
      runGrants: this.runPermissions?.count(chat.id) || 0,
      approvals: this.approvalCards(chat),
      error: this.errors.get(chat.id) ?? null,
      pet: this.pet(),
      answerTokens: run ? run.answerTokens : (this.lastAnswers.get(chat.id) ?? 0),
      credits: this.credits,
      steers: run ? (run.engine?.steers || []).map((/** @type {any} */ s) => s.text) : [],
      workspace: !!this.tools.root(),
      readOnly: readOnly(), readOnlyLocked: policy.locked("readOnly"),
      // Each chip says what it will cost: about how many tokens when it goes whole (sent again with every step of
      // the task), or that it goes by its path, for the model to read the lines it needs.
      visualIds: this.attachments.filter(a => a.visual).map(a => a.id),
      attachments: ((whole) => this.attachments.map((a) => a.kind === "image"
        ? { id: a.id, label: attachmentLabel(a), image: true, peek: "", tokens: IMAGE_TOKENS, byPath: false,
          ...(a.visual ? { visual: true } : { later: IMAGE_TOKENS_LOW }) }
        : { id: a.id, label: attachmentLabel(a), paste: a.kind === "paste" || !!a.pasted, terminal: a.kind === "terminal", preview: a.kind === "preview", failed: !!a.failed,
          peek: (a.kind === "terminal" || a.kind === "preview") && a.errorSummary
            ? `${a.errorSummary}\n${String(a.text || "").split("\n").slice(0, 4).join("\n")}`.slice(0, 400)
            : (a.text === undefined ? a.full : String(a.text).split("\n").slice(0, 6).join("\n").slice(0, 400)),
          tokens: whole.has(a) ? Math.max(1, Math.round(a.text.length / 4)) : 0, byPath: !a.visual && !whole.has(a),
          ...(a.visual ? { visual: true, overLimit: !whole.has(a) } : {}) }))(this.inlineAttachments()),
      localhostUrl: this.activeServer?.url ? { url: this.activeServer.url, label: this.activeServer.label } : null,
      lastTerminal: this.lastTerminal ? {
        label: terminalLabel({ command: this.lastTerminal.command, exitCode: this.lastTerminal.exitCode, lines: this.lastTerminal.lines }),
        failed: typeof this.lastTerminal.exitCode === "number" && this.lastTerminal.exitCode !== 0,
      } : null,
      starters: STARTERS.map((s) => ({ id: s.id, title: s.title, blurb: s.blurb })),
      setup: this.setup.view,
      settings: this.setup.view ? null : this.settingsScreen.view,
    });
  }

  /** Stream the viewed chat's live answer text to the webview: coalesced delta appends during streaming, full text on reset/switch. @param {boolean} [reset] */
  postLive(reset = false) {
    if (!this.view) return;
    if (this.view.visible === false) { this._dirtyLive = true; return; }
    this._dirtyLive = false;
    const chatId = this.chat.id;
    const run = this.runs.get(chatId);
    if (run?.finishing) return;
    const text = run ? run.live : "";
    if (reset || this._livePostedChatId !== chatId || this._livePostedLen > text.length) {
      this._clearLiveTimer();
      this._livePostedChatId = chatId;
      this._livePostedLen = text.length;
      this.view.webview.postMessage({ type: "live", chatId, text });
      return;
    }
    if (this._liveTimer) return;
    this._liveTimer = setTimeout(() => {
      this._liveTimer = null;
      if (!this.view || this.view.visible === false || this.chat.id !== chatId) return;
      const current = this.runs.get(chatId);
      if (!current || this._livePostedChatId !== chatId || this._livePostedLen >= current.live.length) return;
      const at = this._livePostedLen;
      const append = current.live.slice(at);
      this._livePostedLen = current.live.length;
      this.view.webview.postMessage({ type: "live", chatId, append, at });
    }, 30);
  }

  postEditor() {
    if (!this.view || this.view.visible === false) return;
    const editor = vscode.window.activeTextEditor;
    const file = editor && editor.document.uri.scheme === "file" ? vscode.workspace.asRelativePath(editor.document.uri, false) : "";
    // A selection only in a file's editor: no other editor's text goes with a message (`selectionBlock`), so one shows no
    // chip and is, to the page, the same as no editor.
    const selection = editor && editor.document.uri.scheme === "file" && !editor.selection.isEmpty
      ? `${editor.selection.start.line + 1}–${editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1)}` : "";
    const ekey = this.editorKey(editor);
    if (ekey === this._lastEditorKey) return;
    const fileKey = this.editorFileKey(editor);
    if (fileKey !== this._lastEditorFileKey) {
      this._lastEditorFileKey = fileKey;
      this._editorFileVersions = new Set();
    }
    this._lastEditorKey = ekey;
    this._lastEditorHadSelection = !!selection;
    this._editorVersion = crypto.randomUUID();
    (this._editorFileVersions ??= new Set()).add(this._editorVersion);
    if (this._editorFileVersions.size > 32) this._editorFileVersions.delete(this._editorFileVersions.values().next().value);
    void this.tryPost(this.view, { type: "editor", file, selection, place: this.selectionPlace(editor), version: this._editorVersion });
  }

  /**
   * A file editor's selection as an opaque name, by the file as Windows reads it (one file whatever the case of its path,
   * as this file's other path keys do) and the exact range; "" with nothing selected or in another editor. The webview
   * keeps a selection chip turned off with it, and Add to chat names the selection it started on.
   * @param {vscode.TextEditor | undefined} editor
   */
  selectionPlace(editor) {
    if (!editor || editor.selection.isEmpty || editor.document.uri.scheme !== "file") return "";
    const { start, end } = editor.selection;
    return crypto.createHash("sha256").update(JSON.stringify([path.resolve(editor.document.uri.fsPath).toLowerCase(),
      start.line, start.character, end.line, end.character]))
      .digest("hex").slice(0, 32);
  }

  /**
   * The saved chat as what the panel shows. A turn (your message, up to the next one you type) that's finished folds
   * its steps into one row (with Undo all), then its answer. The turn that's running shows every step as it happens.
   * @returns {{items: any[]}}
   */
  items(showMemory = this.brainService?.enabled) {
    /** @type {any[]} */
    const flat = [];
    /** @type {Map<string, any>} */
    const steps = new Map();
    const activeRun = this.runs.get(this.chat.id);
    const pendingAskCalls = new Set(
      (activeRun?.approvals || [])
        .filter((/** @type {any} */ a) => (a.kind === asks.ASK_TOOL_NAME || a.name === asks.ASK_TOOL_NAME) && a.callId)
        .map((/** @type {any} */ a) => a.callId),
    );
    const messages = this.chat.messages;
    let turn = -1;
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (message.role === "user" && !message.meta?.resume) turn = index;
      if (this.chat.compaction && index === this.chat.compaction.through) {
        flat.push({ kind: "note", key: "n" + index, text: "Older messages were summarised here to save tokens.", summary: this.chat.compaction.summary || "", turn });
      }
      if (message.role === "user") {
        const recallReceipt = showMemory && message.meta?.brainRecall
          ? (this.brainService?.enrichRecallReceipt?.(this.chat.id, index, message.meta.brainRecall) ?? message.meta.brainRecall)
          : null;
        flat.push({ kind: "user", key: "u" + index, text: message.meta?.typed ?? message.content, chips: message.meta?.chips || [],
          brainRecall: recallReceipt, resume: !!message.meta?.resume, turn,
          index, changeable: !message.meta?.resume && !(this.chat.compaction && index < this.chat.compaction.through) });
      } else if (message.role === "assistant") {
        if (message.content?.trim()) flat.push({ kind: "answer", text: message.content, incomplete: !!message.meta?.incomplete, turn });
        for (const call of message.tool_calls || []) {
          if (call.function.name === "plan") continue; // from before plans were taken out: not shown
          const meta = callMetaOf(call);
          const step = { kind: "step", id: call.id, name: call.function.name, label: meta.label,
            ...(meta.explanation ? { explanation: meta.explanation } : {}),
            ...(meta.commandPreview ? { commandPreview: meta.commandPreview } : {}),
            ...(meta.cwd ? { cwd: meta.cwd } : {}),
            pending: true, path: meta.path, turn };
          steps.set(call.id, step);
          flat.push(step);
        }
      } else if (message.role === "tool") {
        const step = steps.get(message.tool_call_id);
        if (!step) continue;
        const meta = message.meta || {};
        if (asks.validRecord(meta.ask)) {
          // Never surface a provisional unsaved ask-history row while its matching card is still active mid-save.
          if (pendingAskCalls.has(message.tool_call_id)) continue;
          Object.assign(step, {
            kind: "ask",
            key: "a" + index,
            at: index,
            pending: false,
            ask: meta.ask,
            summary: meta.summary || asks.formatSummary(meta.ask),
            failed: !!meta.failed,
            hasOutput: false,
            steer: meta.steer || "",
          });
          continue;
        }
        const subChanges = Array.isArray(meta.changes) ? meta.changes : null;
        const subRemaining = subChanges ? subChanges.filter((/** @type {any} */ c) => c?.path && !c.undone).length : 0;
        if (meta.testStep) step.id = meta.testStep;
        if (step.name === "run" && step.label === "Run" && typeof meta.label === "string" && meta.label.trim()) step.label = meta.label;
        const summary = meta.testStep ? step.label + " · " + String(meta.summary || "") : meta.summary;
        const runInfo = step.name === "run" ? describeRunOutcome(meta.summary, !!meta.failed, message.content, meta.invocation) : null;
        if (!runInfo && meta.failed) step.runOutcome = inactiveStep(meta.summary || "", String(message.content || ""));
        if (step.name === "run" && !step.commandPreview && meta.invocation?.command) {
          step.commandPreview = compactCommandPreview(meta.invocation.command);
        }
        Object.assign(step, { at: index, pending: false, summary, failed: !!meta.failed,
          ...(runInfo ? { runOutcome: runInfo.outcome, runStatus: runInfo.status, ...(runInfo.detached ? { detached: true } : {}), ...(meta.invocation?.repeat ? { remembered: true } : {}) } : {}),
          hasOutput: !!message.content,
          outRev: `c:${index}:${String(message.content || "").length}:${meta.failed ? 1 : 0}:${String(meta.summary || "")}`,
          change: !!(meta.change || (subChanges && subChanges.length)),
          changeCount: subChanges ? subRemaining : (meta.change && !meta.undone ? 1 : 0),
          created: !!meta.change?.created, removed: !!meta.change?.removed,
          noDiff: subChanges ? subRemaining === 0 : !!(meta.change?.removed || meta.change?.moved || meta.change?.copied),
          undone: subChanges ? subRemaining === 0 : !!meta.undone,
          previewable: !meta.failed && !meta.undone && !meta.change?.removed && (step.name === "write_file" || step.name === "edit_file") && isPreviewablePath(meta.change?.shown || step.path),
          steer: meta.steer || "",
          ms: typeof meta.ms === "number" ? meta.ms : null });
      }
    }
    if (this.chat.compaction && this.chat.compaction.through >= messages.length) {
      flat.push({ kind: "note", key: "n" + messages.length, text: "Older messages were summarised here to save tokens.", summary: this.chat.compaction.summary || "", turn });
    }
    for (const step of steps.values()) {
      if (!step.pending) {
        activeRun?.subagents?.delete(step.id);
        activeRun?.steps?.delete(step.id);
        continue;
      }
      const sub = activeRun?.subagents?.get(step.id);
      const live = activeRun?.steps?.get(step.id);
      if (sub?.done) {
        Object.assign(step, { pending: false, running: false, summary: sub.label, failed: sub.failed, hasOutput: !!sub.output,
          outRev: `s:${sub.failed ? 1 : 0}:${String(sub.output || "").length}:${String(sub.label || "")}` });
      } else if (sub) {
        step.running = true;
        step.label = sub.label;
        step.since = sub.since;
      } else if (step.name === asks.ASK_TOOL_NAME) {
        step.running = false;
        if (activeRun && activeRun.approvals?.some((/** @type {any} */ a) => (a.kind === asks.ASK_TOOL_NAME || a.name === asks.ASK_TOOL_NAME) && a.callId === step.id)) {
          step.label = "Waiting for your answer";
        }
      } else if (step.name === "run") {
        step.hasOutput = !!(step.commandPreview || step.label !== "Run");
        const runLive = live?.status === "running" ? live : null;
        if (activeRun && (runLive || step.id === activeRun.running)) {
          const repeat = !!(runLive ? runLive.repeat : activeRun.runningRepeat);
          step.running = true;
          step.since = runLive?.since ?? activeRun.runningSince;
          step.runState = "running";
          step.runStatus = repeat ? "Running · remembered" : "Running";
          step.outRev = `r:running:${repeat ? 1 : 0}`;
        } else if (activeRun && activeRun.approvals?.some((/** @type {any} */ a) => a.name === "run" && a.callId === step.id)) {
          step.running = false;
          step.runState = "approval";
          step.runStatus = "Waiting for approval";
          step.outRev = "r:approval:0";
        } else if (activeRun && activeRun.queuedCommand === step.id) {
          step.running = false;
          step.runState = "folder";
          step.runStatus = "Waiting for folder";
          step.outRev = "r:folder:0";
        } else {
          step.running = false;
          step.runState = "queued";
          step.runStatus = "Queued";
          step.outRev = "r:queued:0";
        }
      } else if (live?.status === "done") {
        Object.assign(step, {
          pending: false,
          running: false,
          summary: live.summary,
          failed: !!live.failed,
          ...(live.runOutcome ? { runOutcome: live.runOutcome } : {}),
          hasOutput: !!live.hasOutput,
          outRev: `p:${live.failed ? 1 : 0}:${String(live.output || "").length}:${String(live.summary || "")}`,
          ms: typeof live.ms === "number" ? live.ms : null,
        });
      } else if (live?.status === "held") {
        step.pending = true;
        step.running = false;
        step.held = true;
        step.hasOutput = false;
      } else if (live?.status === "running") {
        step.running = true;
        step.since = live.since;
      } else {
        step.running = !!activeRun && step.id === activeRun.running;
        if (step.running) step.since = activeRun.runningSince; // the panel shows a clock on it
      }
    }
    // The turn that's running in this chat now (none when it's idle, even if other chats are working).
    const running = activeRun ? turn : -2;
    /** @type {any[]} */
    const items = [];
    if (this.chat.forkedFrom) items.push({ kind: "note", key: "fork", text: `A copy of "${this.chat.forkedFrom.title}" to carry on in. The original is unchanged.` });
    for (let from = 0; from < flat.length;) {
      const at = flat[from].turn;
      let to = from;
      while (to < flat.length && flat[to].turn === at) to++;
      const segment = flat.slice(from, to);
      from = to;
      if (at === running || at < 0) { items.push(...segment); continue; }
      // A finished turn: your message, its steps (and any words between them) folded, then the answer.
      // Up to and including your message (a "summarised here" note can come before it).
      const head = segment.findIndex((item) => item.kind === "user" && !item.resume) + 1;
      const lastStep = segment.reduce((found, item, index) => item.kind === "step" ? index : found, -1);
      const answerAt = segment.reduce((found, item, index) => item.kind === "answer" && index > lastStep ? index : found, -1);
      const tail = answerAt >= 0 ? answerAt : segment.length;
      const inner = segment.slice(head, tail);
      const folded = inner.filter((item) => item.kind === "step");
      items.push(...segment.slice(0, head));
      if (folded.length) {
        const changes = folded.reduce((sum, item) => sum + (typeof item.changeCount === "number" ? item.changeCount : (item.change && !item.undone ? 1 : 0)), 0);
        let failed = 0, stopped = 0, declined = 0, notRun = 0;
        for (const item of folded) {
          if (item.pending) continue;
          if (item.runOutcome === "stopped") stopped++;
          else if (item.runOutcome === "declined") declined++;
          else if (item.runOutcome === "skipped") notRun++;
          else if (item.failed) failed++;
        }
        items.push({ kind: "fold", id: "t" + at, items: inner, steps: folded.length, changes,
          failed,
          ...(stopped ? { stopped } : {}),
          ...(declined ? { declined } : {}),
          ...(notRun ? { notRun } : {}),
          // How long the turn worked, start to finish (Resumes included, waits for your approval left out). A chat from
          // before this was kept has none: nothing is shown then (the steps' own times left out the model's).
          worked: Number(this.chat.messages[at]?.meta?.worked) || 0,
          undoAll: changes >= 2 ? { at, count: changes } : null, reviewAll: changes >= 1 ? { at } : null });
      } else items.push(...inner);
      items.push(...segment.slice(tail));
    }
    return { items };
  }

  updateStatusBar() {
    if (!this.statusBar) return;
    const tokens = this.chat.usage.tokens;
    // The latest answer's count is its own chat's: not shown on another.
    const activeRun = this.runs.get(this.chat.id);
    const answer = activeRun ? activeRun.answerTokens : (this.lastAnswers.get(this.chat.id) ?? 0);
    const left = this.credits ? ` · ${compact(this.credits.remaining)} left` : "";
    // An Assist model's tokens aren't counted against the allowance: shown apart, so a chat on one doesn't read as 0.
    const unbilled = Number(this.chat.usage.assistTokens) || 0;
    const u = /** @type {any} */ (this.chat.usage);
    const settings = this.settings();
    const discountShare = settings.cacheDiscount === "on" && this.cacheDiscount?.state?.value === "on" && Number.isFinite(this.cacheDiscount.state.share)
      ? this.cacheDiscount.state.share : 0;
    const cacheSaved = discountShare && u.cached > 0 ? Math.round(u.cached * discountShare) : 0;
    const split = u.prompt || u.output ? `\nPrompt: ${(u.prompt || 0).toLocaleString()}` +
      (u.cached ? ` (${u.cached.toLocaleString()} cached, ${Math.round(u.cached / Math.max(1, u.prompt) * 100)}%)` : "") +
      ` · Output: ${(u.output || 0).toLocaleString()}` + (u.thinking ? ` (${u.thinking.toLocaleString()} thinking)` : "") +
      (cacheSaved ? `\nCache savings: ~${cacheSaved.toLocaleString()} tokens (~${Math.round(discountShare * 100)}% discount)` : "") +
      (u.cacheDrops ? `${cacheSaved ? " · " : "\n"}${u.cacheDrops} cache drop${u.cacheDrops === 1 ? "" : "s"}` : "") +
      (u.memoryToolCacheDrops ? `\n${u.memoryToolCacheDrops} cache drop${u.memoryToolCacheDrops === 1 ? "" : "s"} after memory tool change` : "") : "";
    this.statusBar.text = `$(symbol-misc) ${!tokens && unbilled ? `${compact(unbilled)} assist` : compact(tokens)}${left}`;
    this.statusBar.tooltip = `Solder: this chat has used ${tokens.toLocaleString()} tokens` +
      (unbilled ? ` on Tool models, and ${unbilled.toLocaleString()} on Assist models (free — depends on your gateway)` : "") +
      (answer ? `, the latest answer ${answer.toLocaleString()}` : "") +
      (this.credits ? `.\n${this.credits.remaining.toLocaleString()} of ${this.credits.limit.toLocaleString()} left (${this.credits.bucket})` +
        (this.credits.resetSeconds ? `, resets in about ${Math.round(this.credits.resetSeconds / 3600)} h` : "") : "") + "." + split;
    this.statusBar.show();
  }

  /** @param {vscode.Webview} webview @param {vscode.Uri} media */
  html(webview, media) {
    const nonce = require("node:crypto").randomBytes(18).toString("base64url");
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, "panel.css"));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, "panel.js"));
    return fs.readFileSync(path.join(media.fsPath, "panel.html"), "utf8")
      .replace(/\{\{csp\}\}/g, `default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}'; font-src ${webview.cspSource}; form-action 'none'; base-uri 'none'; frame-src 'none';`)
      .replace(/\{\{nonce\}\}/g, nonce).replace("{{css}}", css.toString()).replace("{{js}}", js.toString())
      .replace("{{pet}}", webview.asWebviewUri(vscode.Uri.joinPath(media, "pet.js")).toString());
  }
}

/**
 * Text with its control characters taken out, all but tab and new line (a carriage return before a new line just
 * goes; one alone would be Enter to a terminal). @param {string} text
 */
function withoutControls(text) {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const code = ch.charCodeAt(0);
    if (code === 9 || code === 10 || (code >= 32 && code !== 127 && !(code >= 128 && code <= 159))) out += ch;
  }
  return out;
}

/** What VS Code calls PowerShell (Windows PowerShell and PowerShell 7 alike) as a terminal's shell. */
const PWSH = new Set(["pwsh", "powershell"]);

/**
 * The shell VS Code says is running in a terminal ("pwsh", "bash", "cmd" and so on), or undefined when it can't
 * tell. A terminal just made is given up to 5 seconds to start. @param {vscode.Terminal} terminal @param {boolean} wait
 * @returns {Promise<string | undefined>}
 */
async function terminalShell(terminal, wait) {
  const now = () => { try { return /** @type {any} */ (terminal).state?.shell || undefined; } catch { return undefined; } };
  const end = Date.now() + (wait ? 5000 : 0);
  while (!now() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
  return now();
}

/** Idle duration between consecutive replies, for cache-drop log lines: "12s", "6m 12s", "1h 12m". @param {number} ms */
function formatIdle(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** A number setting held to its range (the fallback when it isn't a number at all). @param {unknown} value @param {number} low @param {number} high @param {number} fallback */
function clamp(value, low, high, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : fallback;
}

/** 12345 → "12.3k". @param {number} n */
/** The chats the dropdown shows: the newest 100 that aren't archived (pinned ones always), and the newest 100 archived. @param {any[]} all */
function chatList(all) {
  const live = all.filter((c) => !c.archived);
  const archived = all.filter((c) => c.archived);
  return [...live.filter((c) => c.pinned), ...live.filter((c) => !c.pinned && c.draft),
    ...live.filter((c) => !c.pinned && !c.draft).slice(0, 100), ...archived.slice(0, 100)];
}

/** What a reply's tool calls are, while they're still being written: "Writing src/app.ps1 · 4.2 KB so far". */
function draftingLabel(/** @type {{name: string, chars: number, path: string}[]} */ calls) {
  const last = calls[calls.length - 1];
  if (!last) return "Thinking…";
  const size = last.chars >= 1024 ? `${(last.chars / 1024).toFixed(1)} KB` : `${last.chars} characters`;
  const what = { write_file: "Writing", edit_file: "Editing", move_item: "Moving", remove_item: "Removing", delegate: "Delegating" }[last.name] || "Preparing";
  const target = last.path ? last.path.split(/[\\/]/).slice(-2).join("/") : last.name || "a step";
  const more = calls.length > 1 ? ` (step ${calls.length})` : "";
  if (last.name === "delegate") return "Delegating" + more + " · " + size + " so far";
  return `${what} ${target}${more} · ${size} so far`;
}

/** Default file extension when saving a fenced code block via Save to file. @type {Record<string, string>} */
const CODE_EXT = {
  ps1: ".ps1", powershell: ".ps1", pwsh: ".ps1", sh: ".sh", bash: ".sh", zsh: ".sh", bat: ".bat", cmd: ".cmd",
  js: ".js", javascript: ".js", mjs: ".mjs", cjs: ".cjs", ts: ".ts", typescript: ".ts", jsx: ".jsx", tsx: ".tsx",
  py: ".py", python: ".py", json: ".json", jsonc: ".json", yaml: ".yml", yml: ".yml", toml: ".toml", xml: ".xml",
  html: ".html", htm: ".html", css: ".css", scss: ".scss", sql: ".sql", md: ".md", markdown: ".md",
  cs: ".cs", csharp: ".cs", cpp: ".cpp", c: ".c", h: ".h", go: ".go", rs: ".rs", rust: ".rs", java: ".java",
  st: ".st", scl: ".scl", vbs: ".vbs", ini: ".ini", reg: ".reg", csv: ".csv",
};

function compact(n) {
  return n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k" : String(n);
}

/** Strip stray markdown fences, think tags or surrounding quotes from a generated commit message. @param {string} raw */
function cleanCommitMessage(raw) {
  let text = String(raw ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/\r\n?/g, "\n").trim();
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  if ((text.startsWith("\"") && text.endsWith("\"")) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1).trim();
  return text;
}

/** Parse `/review [fork] [base]` arguments into `{ fork, base }`. @param {string} raw */
function parseReviewArg(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { fork: false, base: "" };
  const forkMatch = /^fork(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (forkMatch) return { fork: true, base: (forkMatch[1] || "").trim() };
  return { fork: false, base: trimmed };
}

/** Parse `#L10`, `#L10-L20`, `#L10C4`, `#L10C4-L20C8`, `#10`, `#10:4`, `#10,4` fragments. @param {string} hash */
function parseLineFragment(hash) {
  const frag = String(hash || "").replace(/^#/, "");
  const m = /^L(\d+)(?:[C:](\d+))?(?:-L?(\d+)(?:[C:](\d+))?)?$/i.exec(frag)
    || /^(\d+)(?:[:,](\d+))?(?:-(\d+)(?:[:,](\d+))?)?$/.exec(frag);
  if (!m) return null;
  const posInt = (/** @type {string | undefined} */ v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
  };
  const line = posInt(m[1]);
  if (!line) return null;
  return { line, column: posInt(m[2]), endLine: posInt(m[3]), endColumn: posInt(m[4]) };
}

/** Strip a trailing `:line`, `:line:col`, `:line-endLine`, or `:line:col-endLine:endCol` suffix. @param {string} text */
function parseColonPosition(text) {
  const cm = /^(.+?):(\d+)(?::(\d+))?(?:-(\d+)(?::(\d+))?)?$/.exec(text);
  if (!cm || /^[a-z]$/i.test(cm[1]) || /^file:\/+$/i.test(cm[1])) return null;
  const posInt = (/** @type {string | undefined} */ v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
  };
  const line = posInt(cm[2]);
  if (!line) return null;
  return {
    path: cm[1],
    pos: { line, column: posInt(cm[3]), endLine: posInt(cm[4]), endColumn: posInt(cm[5]) },
  };
}

/**
 * If a chat link decoded to a UNC path (`\\server\share\...`) that sits strictly inside the verified native UNC
 * identity of a configured mapped-drive workspace root (e.g. `M:\repo` -> `\\server\share\repo`), translate the
 * contained suffix back to that mapped drive root before normal resolution. Never probes the requested UNC target
 * itself; if a root's native mapping is unavailable, it is skipped and the UNC target remains refused.
 * @param {string} given @param {string[]} roots
 */
function mapUncToMappedRoot(given, roots) {
  if (process.platform !== "win32" || !/^[\\/]{2}[^\\/:]+[\\/][^\\/:]+/.test(given) || !Array.isArray(roots) || !roots.length) {
    return given;
  }
  const uncFull = path.resolve(given);
  if (!/^\\\\[^\\/:]+\\[^\\/:]+(?:\\.*)?$/i.test(uncFull)) return given;
  if (roots.some((r) => /^[\\/]{2}/.test(r) && within(uncFull, r))) return given;
  /** @type {{root: string, native: string} | null} */
  let best = null;
  for (const rawRoot of roots) {
    const root = path.resolve(String(rawRoot || ""));
    if (!/^[a-z]:\\/i.test(root)) continue;
    let nativeRaw = "";
    try { nativeRaw = fs.realpathSync.native(root); } catch { continue; }
    const native = normalizeRealPath(nativeRaw);
    if (!native || !/^\\\\[^\\/:]+\\[^\\/:]+(?:\\.*)?$/i.test(native)) continue;
    if (!within(uncFull, native)) continue;
    if (!best || native.length > best.native.length) best = { root, native };
  }
  if (!best) return given;
  const rel = path.relative(best.native, uncFull);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return given;
  const translated = rel ? path.join(best.root, rel) : best.root;
  return within(translated, best.root) ? translated : given;
}

/**
 * Parse a clickable chat file reference — workspace/local path, `solder:help`, or `file://` URI — into a clean
 * filesystem path plus optional 1-based line/column range. Rejects unsafe URI schemes (`javascript:`, `command:`,
 * `vscode:`, `data:`, etc.), malformed `file:` URIs, control characters, and Windows device/namespace prefixes.
 * @param {string} raw
 * @param {{line?: number, column?: number, endLine?: number, endColumn?: number}} [fallback]
 * @returns {{path: string, line?: number, column?: number, endLine?: number, endColumn?: number, fromFileUrl: boolean}}
 */
function parseChatFileRef(raw, fallback = undefined) {
  const posInt = (/** @type {any} */ v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
  };
  let text = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
  if (text.startsWith("<") && text.endsWith(">")) text = text.slice(1, -1).trim();
  if (!text) throw new Error("Empty file path");
  if (/[\x00-\x1f\x7f]/.test(text)) throw new Error("Invalid control character in file path");

  const basePos = {
    line: posInt(fallback?.line),
    column: posInt(fallback?.column),
    endLine: posInt(fallback?.endLine),
    endColumn: posInt(fallback?.endColumn),
  };
  const mergePos = (/** @type {{line?: number, column?: number, endLine?: number, endColumn?: number} | null} */ p) => ({
    line: p?.line ?? basePos.line,
    column: p?.column ?? (p?.line !== undefined ? undefined : basePos.column),
    endLine: p?.endLine ?? (p?.line !== undefined ? undefined : basePos.endLine),
    endColumn: p?.endColumn ?? (p?.line !== undefined ? undefined : basePos.endColumn),
  });

  if (/^solder:(?:help|docs|reference)$/i.test(text)) {
    return { path: text, ...mergePos(null), fromFileUrl: false };
  }

  if (/^file:/i.test(text)) {
    if (!/^file:\//i.test(text)) throw new Error("Invalid file URI");
    let url = new URL(text);
    const fragPos = url.hash ? parseLineFragment(url.hash) : null;
    url.hash = "";
    url.search = "";
    if (!url.hostname && /^\/\/[^/]+\/[^/]+/.test(url.pathname)) {
      url = new URL("file:" + url.pathname);
    }
    if (url.hostname === "." || url.hostname === "?") throw new Error("Invalid file URI host");
    if (url.hostname && !/^\/[^/]+(?:\/|$)/.test(url.pathname)) throw new Error("Invalid UNC file URI");
    let fsPath = fileURLToPath(url);
    if (!fsPath || /[\x00-\x1f\x7f]/.test(fsPath)) throw new Error("Invalid decoded file path");
    if (/^[a-z]:$/i.test(fsPath) || /^[\\/]{2}[.?][\\/]/.test(fsPath)) throw new Error("Invalid Windows path");
    let pos = fragPos;
    if (!pos) {
      const colon = parseColonPosition(fsPath);
      if (colon) {
        fsPath = colon.path;
        pos = colon.pos;
      }
    }
    if (/^[a-z]:$/i.test(fsPath)) throw new Error("Invalid Windows drive path");
    return { path: fsPath, ...mergePos(pos), fromFileUrl: true };
  }

  if (/^[\\/]{2}[.?][\\/]/.test(text)) throw new Error("Invalid Windows namespace path");
  if (!/^[a-z]:[\\/]/i.test(text)) {
    if (/^(?:javascript|vbscript|data|command|vscode|vscode-insiders|blob|about|http|https|mailto|tel|sms|ftp|ftps|ssh|git|ws|wss|chrome|edge|ms-[a-z0-9-]+):/i.test(text)) {
      throw new Error("Unsupported URI scheme");
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) throw new Error("Unsupported URI scheme");
    if (/^[a-z][a-z0-9+.-]+:/i.test(text) && !/^[a-z0-9._+-]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:#L?\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?)?$/i.test(text)) {
      throw new Error("Unsupported URI scheme");
    }
  }

  /** @type {{line?: number, column?: number, endLine?: number, endColumn?: number} | null} */
  let pos = null;
  const hashAt = text.indexOf("#");
  if (hashAt > 0) {
    const parsedFrag = parseLineFragment(text.slice(hashAt + 1));
    if (parsedFrag) {
      pos = parsedFrag;
      text = text.slice(0, hashAt);
    }
  }
  if (!pos) {
    const colon = parseColonPosition(text);
    if (colon) {
      text = colon.path;
      pos = colon.pos;
    }
  }
  return { path: text, ...mergePos(pos), fromFileUrl: false };
}

module.exports = { SolderPanel, KEY, withoutControls, cleanCommitMessage, parseReviewArg, parseChatFileRef };
