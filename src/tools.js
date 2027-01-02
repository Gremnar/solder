// @ts-check
"use strict";
/**
 * The tools, on VS Code's own APIs: documents (so reads see unsaved edits and edits go through the
 * editor), its bundled ripgrep, findFiles and diagnostics. These native operations never start a shell.
 * Every change keeps a backup, so each step can be reviewed (VS Code's diff) and undone.
 */
const vscode = require("vscode");
const { config: solderSettings, policy } = require("./config.js");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { RESULTS, TEXTS } = require("./prompt.js");
const { DocsIndex, EmbedBudget, EmbedCache, meaningFloor, available: docsAvailable, documentText, isOffice, isSqlite, loose, SIGNED, signatureBlocks, decodeText, isWindows1252, encodeWindows1252 } = require("./docs.js");
const { runWorkerTask, WorkerTimeoutError, WorkerAbortError } = require("./worker.js");
const { trustedProgram } = require("./command-runner.js");
const skills = require("./skills.js");
const { describe } = require("./review.js");
const { textKind, textOutline, outlineLines, definedIn } = require("./outline.js");

const MAX_READ_LINES = 2000;
const MAX_OUTPUT_CHARS = 30_000;
/** A line longer than this (minified or generated code) is shown by its start only... */
const LONG_LINE_CHARS = 2_000;
/** ...this much of it. */
const LONG_LINE_SHOWN = 1_000;
/** A read of at most this many lines shows long lines whole. */
const NARROW_READ_LINES = 3;
/** In a search, the text either side of a match in a long line, and how many matches a line shows. */
const AROUND_MATCH = 120;
const MATCHES_A_LINE = 3;
/** What ripgrep puts after a long line's first columns. */
const RG_OMITTED = " [... omitted end of long line]";
const MAX_SEARCH_LINES = 200;
const MAX_FOUND = 300;
const DIAGNOSTICS_WAIT_MS = 1200;
/** Languages that have never reported diagnostics (plain JavaScript, Markdown) get a short wait instead. */
const DIAGNOSTICS_SHORT_MS = 600;
/** problems with a path: how long to wait for the file's diagnostics to arrive (or refresh). */
const PROBLEMS_WAIT_MS = 1500;
/** ... and for a file opened just for the check: its language server may be starting (shorter where it never reports). */
const PROBLEMS_COLD_MS = 4000;
const PROBLEMS_UNKNOWN_MS = 600;
/** Short-TTL cache window (ms) for verified plain ancestor dirs and workspace root realpaths (invalidated on workspace/fs mutations). */
const PATH_CACHE_TTL_MS = 4_000;
/** Once a file's diagnostics change, a moment more for the rest of them. */
const DIAGNOSTICS_SETTLE_MS = 250;
/** The diagnostics waits by name, as WorkspaceTools uses them: tests pass shorter ones. */
const DIAGNOSTIC_WAITS = Object.freeze({ edit: DIAGNOSTICS_WAIT_MS, short: DIAGNOSTICS_SHORT_MS, problems: PROBLEMS_WAIT_MS,
  cold: PROBLEMS_COLD_MS, unknown: PROBLEMS_UNKNOWN_MS, settle: DIAGNOSTICS_SETTLE_MS });
/** A reply's changed files that aren't in a tab are opened in a background tab for their check: at most this many. */
const MAX_CHECK_TABS = 8;
/** Code VS Code itself checks (JavaScript, TypeScript, JSON, CSS): worth a background tab for the check. */
const CODE_FILE = /\.(m?[jt]sx?|c[jt]s|jsonc?|css|scss|less)$/i;
/**
 * Code only an extension checks. A change to one, where nothing has reported problems in its kind of file, says it
 * wasn't checked: silence there isn't "no errors". Plain text, Markdown, JSON, logs and the like get no such note.
 */
const NEEDS_EXTENSION = /\.(ps1|psm1|psd1|bat|cmd|st|scl|xml|sql|py|cs|vb|java|c|h|cc|cpp|hpp|go|rs|rb|php|sh|lua|pl|r|kt|swift|dart)$/i;
/** A definition's code: at most this many characters (a minified line can be enormous). */
const MAX_DEFINITION_CHARS = 8_000;
/** Whole-word text matches added to references the language server didn't count. */
const MAX_EXTRA_MATCHES = 15;
/** Matches kept per file in a multi-file search, so one busy file can't crowd out the rest. */
const MAX_PER_FILE = 50;
/** Languages Solder outlines by text whose identifiers are case-insensitive. */
const CASELESS_KIND = new Set(["powershell", "st", "twincat", "sql", "batch"]);
const MAX_OUTLINE = 400;
/** A language server that's still starting answers with nothing: how long to keep asking. */
const OUTLINE_WAITS_MS = [500, 1000, 1500];
/** How long a definition or reference lookup may take before it counts as "found nothing". */
const LOOKUP_MS = 15_000;
const MAX_DEFINITIONS = 5;
/** Files a name's text matches are in that Solder's own outline looks through for its definition (no language support). */
const TEXT_LOOKUP_FILES = 20;
/** A file this long that gets no outline from a language at all: that language has none, so it isn't waited for again. */
const SILENT_LINES = 50;
const MAX_DEFINITION_LINES = 80;
const MAX_REFERENCES = 100;
const MAX_CHANGED = 200;
const MAX_BLAME_LINES = 200;
const MAX_LOG_COMMITS = 50;
/** Lines that still mention a moved file's name, shown with the move. */
const MOVE_MENTIONS = 20;
const MAX_DIFF_CHARS = 30_000;
/** With no path, the whole diff comes along with the file list when it's this small (saves a call per file). */
const INLINE_DIFF_CHARS = 12_000;
const GIT_MS = 20_000;
/**
 * Every git call starts with these: no pager, no colour, no fsmonitor hook, no optional locks, and (for
 * diffs, see gitDiffArgs) no external diff drivers or textconv filters, so a repository's own config can't
 * make Solder run other programs. Status may still run the filters set up for you or the whole PC (Git LFS, say),
 * as VS Code's own Source Control view does; a repository's own filters are switched off (see quietFilters).
 */
const GIT_SAFE = ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false",
  "-c", "color.ui=false", "-c", "diff.external="];
const MAX_REMOVE_BACKUP_BYTES = 200 * 1024 * 1024;
const BACKUP_GONE = "That step's backup was cleared to keep Solder's storage under its limit (Storage limit in the settings), so it can't be undone.";
const MAX_REMOVE_BACKUP_FILES = 20_000;

class ToolError extends Error {
  /** @param {string} message @param {string} [detail] more for the model (such as the file's lines), not for the step's line */
  constructor(message, detail = "") { super(message); this.detail = detail; }
}

/** A save that went through, but the disk doesn't hold the text it was given: a commit to check, never one undone. */
class SavedOtherwise extends ToolError {}
/** The versioned edit ran but Solder stopped before requesting a save (or rollback failed). */
class UnsavedEdit extends ToolError {}
/** A failed/rejected save where disk was confirmed unchanged and the editor text was rolled back cleanly. */
class SaveReverted extends ToolError {}
/** A failed/rejected save or unexpected post-apply state where disk changed or could not be confirmed unchanged. */
class SaveUncertain extends ToolError {}

/** Only an intact created/copied item can be retried from the local Undo UI. */
class TrashFailed extends Error {
  /** @param {string} confirmed @param {boolean} force @param {string} identity */
  constructor(confirmed, force, identity) {
    super("Moving the item to the Recycle Bin failed. Check the item and try Undo again.");
    this.confirmed = confirmed;
    this.force = force;
    this.identity = identity;
  }
}

/** A missed edit shows at most this many of the file's lines around where it was meant to go. */
const MISS_LINES = 40;
/** ... and old_text found in several places, this many of them, with a line either side. */
const MISS_PLACES = 3;
/** A missing path: at most this many files suggested in its place, found within this long. */
const NEARBY_MAX = 6;
const NEARBY_MS = 3_000;
/** A search or symbols result brings at most this many folder rules files the chat hasn't been given. */
const MAX_RULES_A_RESULT = 2;
/** A folder given as a file: at most this many of its entries listed. */
const FOLDER_ENTRIES_MAX = 100;
/** A content search stops after this long. */
const SEARCH_MS = 30_000;

class WorkspaceTools {
  /** @param {vscode.ExtensionContext} context
   * @param {{waits?: Partial<typeof DIAGNOSTIC_WAITS>}} [options] waits: the diagnostics waits in milliseconds, for tests */
  constructor(context, { waits = {} } = {}) {
    this.context = context;
    this.waits = Object.freeze({ ...DIAGNOSTIC_WAITS, ...waits });
    /** The skills folder of the project the chat being worked in belongs to ("" for none): its skills are offered there. */
    this.projectSkills = "";
    /** The active chat's per-chat scratch folder ("" for none): throwaway scripts/notes outside git without approval prompts. */
    this.scratchDir = "";
    /** @type {Set<string>} files you attached by path (lower case): read without asking */
    this.attached = new Set();
    /** @type {string | null | undefined} */
    this._rg = undefined;
    /** Languages whose symbol provider has answered: an empty outline from them is real, not a slow start. */
    this._outlined = new Set();
    /** Languages that gave no outline after the whole wait: asked again each time, but not waited for. */
    this._silent = new Set();
    /** @type {DocsIndex | null | undefined} the docs index, once opened (null: no SQLite here) */
    this._docs = undefined;
    this._docsLifetime = new AbortController();
    /** @type {Set<Promise<unknown>>} */
    this._docsReaders = new Set();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this._docsTimer = undefined;
    /** Languages whose diagnostics VS Code has reported: an edit there is worth waiting for. */
    this._diagnosed = new Set();
    /** Per language, the problems checks after a save: how many, how many waited it out, and how soon the rest heard.
     * Shared with forChat() views. @type {Map<string, {checks: number, timeouts: number, waitedMs: number, heard: number, totalMs: number, maxMs: number}>} */
    this._diagnosticTimes = new Map();
    try {
      for (const [uri, list] of vscode.languages.getDiagnostics?.() || []) {
        if (!list?.length) continue;
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        if (doc) this._diagnosed.add(doc.languageId);
      }
    } catch { /* startup or test mock without getDiagnostics() */ }
    context.subscriptions?.push(vscode.languages.onDidChangeDiagnostics((event) => {
      for (const uri of event.uris) {
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        if (doc) this._diagnosed.add(doc.languageId);
      }
    }));
    /** The chat's working folder, relative to the workspace folder ("" for the workspace folder itself). */
    this.folder = "";
    /** Edits whose problems check waits for a later edit to the same file in the same reply. @type {Map<string, any>} */
    this._pendingProblems = new Map();
    /** Files already said to be unchecked, each once a task ("task|path"). @type {Set<string>} */
    this._notChecked = new Set();
    /** Closed mixed-EOL files opened only transiently in a background tab for diagnostics (never user-opened). @type {Set<string>} */
    this._bgClosedMixed = new Set();
    /** Cached git-repo check for the current workspace roots (avoids hitting network shares on every UI redraw). */
    this._gitCache = { key: "", value: false, at: 0 };
    /** Short-TTL verified plain (non-symlink) ancestor directory stats inside workspace roots. @type {Map<string, {at:number, dev:bigint, ino:bigint, birthtimeNs:bigint}>} */
    this._plainDirs = new Map();
    /** Short-TTL workspace root realpath cache (invalidated on workspace folder change or mismatch). @type {Map<string, {at:number, real:string}>} */
    this._rootReals = new Map();
    /** Per-turn negative instruction-file (`AGENTS.md`) probe cache keyed by immutable run/message identity. @type {Map<string, Set<string>>} */
    this._negRules = new Map();
    /** Short-TTL git executable cache for `changes` (cleared on workspace/fs invalidation or spawn error). */
    this._gitPathCache = { value: "", at: 0 };
    if (typeof vscode.workspace.onDidChangeWorkspaceFolders === "function") {
      context.subscriptions?.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this._invalidatePathCaches();
        this._invalidateNegRules();
      }));
    }
    /** Root owner of shared caches, listeners and DocsIndex so `forChat()` clones never duplicate them. */
    this._root = this;
    /** Monotonic per-chat-scope run token so history rewrites or new runs never reuse stale `_negRules` entries. */
    this._negRunId = 0;
    /** @type {{base:string, roots:string[], folder:string, project:string, home:string, binding:string, rootStat?:(folder:string)=>{dev:bigint, ino:bigint, birthtimeNs:bigint}|undefined, rootsCurrent?:()=>boolean, current:(homes?:Map<string,string>,first?:import("node:fs").BigIntStats)=>boolean, currentAsync:(homes?:Map<string,string>,signal?:AbortSignal)=>Promise<boolean>} | undefined} */
    this.location = undefined;
  }

  /** Clear short-TTL ancestor/root/git path caches (called on workspace folder change, approval boundary, move/remove, or mismatch). */
  _invalidatePathCaches() {
    const r = this._root || this;
    r._plainDirs?.clear();
    r._rootReals?.clear();
    r._gitPathCache = { value: "", at: 0 };
  }

  /** Clear per-turn negative `AGENTS.md` probe cache (called on approval boundary, instruction-file write/move, or workspace change). */
  _invalidateNegRules() {
    const r = this._root || this;
    r._negRules?.clear();
  }

  /** Per-turn negative-probe set keyed by immutable run token + last user message object identity (immune to history rewrites). @param {any} chat */
  _negRuleSet(chat) {
    if (!chat || !Array.isArray(chat.messages) || !chat.messages.length) return null;
    const store = (this._root || this)._negRules;
    if (!store) return null;
    let userCount = 0;
    /** @type {any} */
    let lastUser = null;
    for (const m of chat.messages) {
      if (m && m.role === "user") { userCount++; lastUser = m; }
    }
    if (!lastUser || typeof lastUser !== "object") return null;
    let msgId = NEG_MSG_IDS.get(lastUser);
    if (!msgId) NEG_MSG_IDS.set(lastUser, msgId = ++negRuleSeq);
    const key = `${this._negRunId || 0}:${chat.id ?? ""}:${msgId}:${userCount}:${String(lastUser.content ?? "").length}`;
    let set = store.get(key);
    if (!set) {
      if (store.size > 32) store.clear();
      set = new Set();
      store.set(key, set);
    }
    return set;
  }

  /**
   * Lightweight per-chat view sharing this instance's VS Code listeners, tool caches, host callbacks and `DocsIndex`,
   * while isolating the chat's folder, scratch folder, attached allowlist, project skills and pending problem state.
   * @param {{folder?: string, scratchDir?: string, attached?: Iterable<string>, projectSkills?: string, project?:string, home?:string}} [scope]
   * @returns {WorkspaceTools}
   */
  forChat(scope = {}) {
    const root = this._root || this;
    const child = Object.create(root);
    child._root = root;
    child._negRunId = ++negRuleSeq;
    child.folder = String(scope.folder || "");
    child.scratchDir = String(scope.scratchDir || "");
    child.attached = new Set(scope.attached || []);
    child.projectSkills = String(scope.projectSkills || "");
    // setFolder and another window's saves affect the next turn only. Never
    // rebase a missing folder onto the main root, including inside a worker.
    if (this.location) child.location = this.location;
    else {
      const roots = [...root.roots()];
      const main = roots[0] || "";
      const base = main && child.folder ? path.resolve(main, child.folder) : main;
      const folders = [...new Set([...roots, ...(base ? [base] : [])])];
      const scratch = child.scratchDir;
      /** @type {Map<string, {dev:bigint, ino:bigint, birthtimeNs:bigint}>} */
      const rootStats = new Map();
      /** @type {any} */
      let boundParsed = null;
      const stamp = (/** @type {Map<string,string>|undefined} */ homes = undefined, /** @type {import("node:fs").BigIntStats|undefined} */ first = undefined) => {
        try {
          if (child.folder && (!base || !roots.some(r => within(base, r)))) return "";
          const boundFolders = boundParsed?.[1];
          return JSON.stringify([scratch && realPath(scratch), folders.map((folder, i) => {
            const st = folder === main && first ? first : fs.statSync(folder, { bigint: true });
            if (!st.isDirectory()) throw new Error();
            rootStats.set(path.resolve(folder).toLowerCase(), { dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs });
            const be = boundFolders?.[i];
            // When the root directory has a nonzero inode matching the bound identity, stat alone verifies it
            // without a redundant native realpath round-trip over SMB. Zero-inode shares still re-resolve realpath.
            if (be && st.ino !== 0n && be[2] !== "0" && String(st.dev) === be[1] && String(st.ino) === be[2] && String(st.birthtimeNs) === be[3]) {
              if (homes && be[0]) homes.set(folder, be[0]);
              return [be[0], be[1], be[2], be[3]];
            }
            // Only a successful native resolution can serve as a prompt's
            // ownership check. Never save a guessed or missing path.
            return [resolvedPath(folder, homes), String(st.dev), String(st.ino), String(st.birthtimeNs)];
          })]);
        } catch { return ""; }
      };
      const stampAsync = async (/** @type {Map<string,string>|undefined} */ homes = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) => {
        try {
          if (child.folder && (!base || !roots.some(r => within(base, r)))) return "";
          const boundFolders = boundParsed?.[1];
          const [realScratch, entries] = await Promise.all([
            scratch ? realPathAsync(scratch, signal) : "",
            Promise.all(folders.map(async (folder, i) => {
              const st = await fs.promises.stat(folder, { bigint: true });
              if (!st.isDirectory()) throw new Error();
              rootStats.set(path.resolve(folder).toLowerCase(), { dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs });
              const be = boundFolders?.[i];
              if (be && st.ino !== 0n && be[2] !== "0" && String(st.dev) === be[1] && String(st.ino) === be[2] && String(st.birthtimeNs) === be[3]) {
                if (homes && be[0]) homes.set(folder, be[0]);
                return [be[0], be[1], be[2], be[3]];
              }
              const real = await resolvedPathAsync(folder, homes, signal);
              return [real, String(st.dev), String(st.ino), String(st.birthtimeNs)];
            })),
          ]);
          return JSON.stringify([realScratch, entries]);
        } catch { return ""; }
      };
      const bound = stamp();
      if (bound) { try { boundParsed = JSON.parse(bound); } catch { boundParsed = null; } }
      const sameBound = (/** @type {string} */ now) => {
        if (!bound || !now) return false;
        if (now === bound) return true;
        if (process.platform !== "win32") return false;
        try {
          const a = JSON.parse(bound), b = JSON.parse(now);
          if (a[0] !== b[0] || !Array.isArray(a[1]) || !Array.isArray(b[1]) || a[1].length !== b[1].length) return false;
          return a[1].every((/** @type {any[]} */ ea, /** @type {number} */ i) => {
            const eb = b[1][i];
            if (!eb || !sameTargetPath(ea[0], eb[0], folders[i])) return false;
            // Only relax inode/birthtime checks when the filesystem genuinely omits inodes (ino === 0n).
            // Never bypass changed nonzero (dev, ino, birthtimeNs) on local or fallback paths.
            if (ea[2] === "0" || eb[2] === "0") {
              return ea[1] === eb[1] || ea[1] === "0" || eb[1] === "0";
            }
            return ea[1] === eb[1] && ea[2] === eb[2] && ea[3] === eb[3];
          });
        } catch { return false; }
      };
      const currentAsync = async (/** @type {Map<string,string>|undefined} */ homes, /** @type {AbortSignal|undefined} */ signal) =>
        !!bound && !signal?.aborted && JSON.stringify(root.roots()) === JSON.stringify(roots) && sameBound(await stampAsync(homes, signal))
          && !signal?.aborted && JSON.stringify(root.roots()) === JSON.stringify(roots);
      /** @type {WeakMap<AbortSignal, Promise<boolean>>} */
      const queued = new WeakMap();
      child.location = { base, roots, folder: child.folder, project: scope.project || "", home: scope.home || "", binding: bound,
        rootStat: (/** @type {string} */ folder) => rootStats.get(path.resolve(folder).toLowerCase()),
        rootsCurrent: () => !!bound && JSON.stringify(root.roots()) === JSON.stringify(roots),
        current: (/** @type {Map<string,string>|undefined} */ homes, /** @type {import("node:fs").BigIntStats|undefined} */ first) => {
          const ok = !!bound && JSON.stringify(root.roots()) === JSON.stringify(roots) && sameBound(stamp(homes, first));
          if (!ok) root._invalidatePathCaches();
          return ok;
        },
        currentAsync: (/** @type {Map<string,string>|undefined} */ homes, /** @type {AbortSignal|undefined} */ signal = undefined) => {
          if (homes || !signal) return currentAsync(homes, signal).then((ok) => { if (!ok) root._invalidatePathCaches(); return ok; });
          // Readers ready together may share the next workspace lookup. Detach before the
          // first syscall so a later reader never inherits an in-flight or completed check.
          let next = queued.get(signal);
          if (!next) {
            next = new Promise(resolve => setImmediate(resolve)).then(() => {
              queued.delete(signal);
              return currentAsync(undefined, signal).then((ok) => { if (!ok) root._invalidatePathCaches(); return ok; });
            });
            queued.set(signal, next);
          }
          return next;
        } };
    }
    child.roots = () => [...child.location.roots];
    child._pendingProblems = new Map();
    child._notChecked = new Set();
    child.dispose = () => {};
    for (const prop of ["_rg", "_docs", "_docsReachable", "_docsProbing", "_docsRun", "_docsAgain",
      "_budget", "_embedCache", "_embedState", "embedder", "pauseEmbedding", "isExhausted", "onDocsLog", "onEmbedWaiting"]) {
      Object.defineProperty(child, prop, {
        get: () => /** @type {any} */ (root)[prop],
        set: (value) => { /** @type {any} */ (root)[prop] = value; },
        enumerable: false,
        configurable: true,
      });
    }
    return child;
  }

  /**
   * Resolved target paths for a mutating tool call so concurrent chats serialize overlapping edits without delaying reads.
   * Invalid or unresolvable paths are omitted so `run()` surfaces its normal validation error untouched.
   * @param {string} name @param {any} args @param {any} [edit] resolved in the same synchronous approval check
   * @returns {string[]}
   */
  lockPaths(name, args, edit) {
    if (!args || typeof args !== "object") return [];
    const raw = name === "move_item" ? [args.from, args.to]
      : (name === "edit_file" || name === "write_file" || name === "remove_item") ? [args.path]
      : [];
    /** @type {string[]} */
    const out = [];
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) continue;
      try {
        const resolved = edit || this.resolve(item);
        if (resolved?.full && !resolved.builtin) {
          out.push(resolved.full);
          const real = resolved.real ?? realPath(resolved.full);
          if (real !== resolved.full) out.push(real);
        }
      } catch { /* let run() report the invalid path directly */ }
    }
    return out;
  }

  /** @param {string} full */
  canonical(full) { return realPath(full); }

  /** Exact assignments may create a file, never a link or directory.
   * Two hard links would give different path locks to the same data.
   * @param {string} full */
  singleFile(full) {
    try {
      const st = fs.lstatSync(full, { bigint: true });
      return st.isFile() && st.nlink === 1n;
    } catch (error) { return /** @type {any} */ (error)?.code === "ENOENT"; }
  }

  /** @param {string} full */
  linkEntry(full) {
    try { return fs.lstatSync(full).isSymbolicLink(); } catch { return true; }
  }

  /** @param {any} args */
  moveDestination(args) {
    const to = this.resolve(args.to).full;
    const into = /[\\/]$/.test(String(args.to).trim()) || (fs.existsSync(to) && fs.statSync(to).isDirectory());
    return into ? path.join(to, path.basename(this.resolve(args.from).full)) : to;
  }

  /** @param {string} full @param {boolean} [dirtyOnly] */
  editors(full, dirtyOnly = false) {
    // Only look up aliases if a candidate actually needs that comparison.
    /** @type {string | undefined} */
    let real;
    /** @type {boolean | undefined} */
    let isDir;
    const win = process.platform === "win32";
    const base = win ? path.basename(full).toLowerCase() : "";
    return vscode.workspace.textDocuments.filter((d) => {
      if ((dirtyOnly && !d.isDirty) || d.uri.scheme !== "file") return false;
      const docPath = d.uri.fsPath;
      if (editorWithin(docPath, full) || sameEditorPath(docPath, full)) return true;
      if (win && !d.isDirty) {
        if (isDir === undefined) {
          try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
        }
        if (!isDir) {
          const docBase = path.basename(docPath).toLowerCase();
          if (docBase !== base && !docBase.includes("~") && !base.includes("~")) return false;
        }
      }
      return editorWithin(realPath(docPath), real ??= realPath(full));
    });
  }

  /** A different URI can have an independent buffer for the same bytes. @param {string} full */
  openTarget(full) {
    const docs = this.editors(full);
    if (docs.length > 1 || (docs.length && !sameEditorPath(docs[0].uri.fsPath, full))) throw new ToolError(TEXTS.targetChanged);
    return docs[0];
  }

  /**
   * A worker may reuse file evidence only for ordinary, saved local files.
   * Re-resolve the original name each time, including the applicable folder rules.
   * Nothing from a dirty buffer, linked file or external attachment is retained.
   * @param {string} raw @param {string} [after] expected text hash after an edit
   * @param {string} [applying] Our verified unsaved edit. Check the original on-disk bytes.
   * @param {{reals?: Map<string,string>, walks?: Map<string,any>, rules?: Map<string,any>}} [memo]
   */
  workerVersion(raw, after, applying, memo) {
    try {
      const reals = memo?.reals || new Map();
      const file = this.resolve(raw, reals, memo?.walks);
      const { full, shown } = file;
      // These are the two unconditionally readable locations. A reference
      // folder or attachment does not qualify, even if reading was approved.
      if (file.builtin || (!file.inside && !this.inScratch(full)) || isNetwork(full)) return null;
      const root = this.rootOf(full);
      const realRoot = root ? (reals.get(root) ?? (reals.set(root, realPath(root)), reals.get(root))) : "";
      const candidates = root ? workerRuleCandidates(full, root, ruleNames()) : [];
      /** @type {{name:string, real:string, st:fs.BigIntStats, data:Buffer}[]} */
      const rules = [];
      for (const candidate of candidates) {
        const key = candidate.toLowerCase();
        let entry = !applying && memo?.rules ? memo.rules.get(key) : undefined;
        if (entry === undefined) {
          const st = fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
          if (!st) entry = null;
          else if (st.isSymbolicLink()) entry = ownFile(candidate, root, realRoot) ? "reject" : null;
          else if (!st.isFile()) entry = null;
          else {
            const real = realPath(candidate);
            if (!within(real, realRoot)) entry = null;
            else if (st.nlink !== 1n || ((!applying || !sameEditorPath(candidate, applying)) && this.dirty(candidate))
              || Number(st.size) > 512 * 1024) entry = "reject";
            else {
              const data = fs.readFileSync(candidate);
              entry = data.length !== Number(st.size) ? "reject" : { name: candidate, real, st, data };
            }
          }
          if (!applying && memo?.rules) memo.rules.set(key, entry);
        }
        if (entry === "reject") return null;
        if (entry) rules.push(entry);
      }
      const st = fs.lstatSync(full, { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || ((!applying || !sameEditorPath(full, applying)) && this.dirty(full))
        || Number(st.size) > 512 * 1024) return null;
      const data = fs.readFileSync(full);
      if (data.length !== Number(st.size)) return null;
      if (after) {
        const decoded = decodeText(data);
        if (decoded === null || hash(decoded) !== after) return null;
      }
      const target = realPath(full);
      if (file.real && file.real !== target) return null;
      const digest = crypto.createHash("sha256");
      let bytes = 0;
      for (const item of [{ name: full, real: target, st, data }, ...rules]) {
        if ((bytes += item.data.length) > 512 * 1024) return null;
        digest.update(JSON.stringify([item.name, item.real, String(item.st.dev), String(item.st.ino), item.data.length]));
        digest.update(item.data);
      }
      return { shown, full: target, bytes, stamp: digest.digest("hex") };
    } catch { return null; }
  }

  /** Async counterpart of `workerVersion` for non-blocking roster freshness checks on slow shares.
   * Produces the exact same stamp, full path, bytes and rejection conditions as `workerVersion`.
   * @param {string} raw @param {string} [after] @param {string} [applying]
   * @param {{reals?: Map<string,string>, walks?: Map<string,any>, rules?: Map<string,Promise<any>>, signal?: AbortSignal}} [memo] */
  async workerVersionAsync(raw, after, applying, memo) {
    try {
      const reals = memo?.reals || new Map();
      const signal = memo?.signal;
      const file = await this.resolveAsync(raw, reals, memo?.walks, signal);
      signal?.throwIfAborted();
      const { full, shown } = file;
      if (file.builtin || (!file.inside && !this.inScratch(full)) || isNetwork(full)) return null;
      const root = this.rootOf(full);
      let realRoot = "";
      if (root) {
        realRoot = reals.get(root) ?? "";
        if (!realRoot) { realRoot = await realPathAsync(root, signal); reals.set(root, realRoot); }
      }
      const candidates = root ? workerRuleCandidates(full, root, ruleNames()) : [];
      const inspectRule = async (/** @type {string} */ candidate) => {
        /** @type {fs.BigIntStats | null} */
        let st;
        try { st = await fs.promises.lstat(candidate, { bigint: true }); }
        catch (err) { if (/** @type {any} */ (err)?.code === "ENOENT") return null; throw err; }
        signal?.throwIfAborted();
        if (st.isSymbolicLink()) return (await ownFileAsync(candidate, root, realRoot, signal)) ? "reject" : null;
        if (!st.isFile()) return null;
        const real = await realPathAsync(candidate, signal);
        if (!within(real, realRoot)) return null;
        if (st.nlink !== 1n || ((!applying || !sameEditorPath(candidate, applying)) && this.dirty(candidate))
          || Number(st.size) > 512 * 1024) return "reject";
        signal?.throwIfAborted();
        const data = await fs.promises.readFile(candidate, { signal });
        return data.length !== Number(st.size) ? "reject" : { name: candidate, real, st, data };
      };
      const inspectMain = async () => {
        const st = await fs.promises.lstat(full, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n || ((!applying || !sameEditorPath(full, applying)) && this.dirty(full))
          || Number(st.size) > 512 * 1024) return null;
        signal?.throwIfAborted();
        const data = await fs.promises.readFile(full, { signal });
        if (data.length !== Number(st.size)) return null;
        if (after) {
          const decoded = decodeText(data);
          if (decoded === null || hash(decoded) !== after) return null;
        }
        const target = await realPathAsync(full, signal);
        if (file.real && file.real !== target) return null;
        return { name: full, real: target, st, data };
      };
      // Inspect the file and its ancestor rule candidates with bounded concurrency.
      const tasks = [
        () => inspectMain(),
        ...candidates.map((candidate) => () => {
          const key = candidate.toLowerCase();
          if (!applying && memo?.rules) {
            let p = memo.rules.get(key);
            if (!p) memo.rules.set(key, p = inspectRule(candidate));
            return p;
          }
          return inspectRule(candidate);
        }),
      ];
      /** @type {any[]} */
      const results = new Array(tasks.length);
      let cursor = 0;
      const workers = Math.min(6, tasks.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        while (cursor < tasks.length) {
          signal?.throwIfAborted();
          const idx = cursor++;
          results[idx] = await tasks[idx]();
        }
      }));
      const main = results[0];
      if (!main) return null;
      const digest = crypto.createHash("sha256");
      let bytes = 0;
      const items = [main];
      for (let i = 1; i < results.length; i++) {
        if (results[i] === "reject") return null;
        if (results[i]) items.push(results[i]);
      }
      for (const item of items) {
        if ((!applying || !sameEditorPath(item.name, applying)) && this.dirty(item.name)) return null;
        if ((bytes += item.data.length) > 512 * 1024) return null;
        digest.update(JSON.stringify([item.name, item.real, String(item.st.dev), String(item.st.ino), item.data.length]));
        digest.update(item.data);
      }
      return { shown, full: main.real, bytes, stamp: digest.digest("hex") };
    } catch { return null; }
  }

  /** Bind a decision to target paths and unsaved editor versions.
   * File edits compare actual bytes via a fresh handle (independent of timestamps, file IDs, or native realpath);
   * move/remove/folder checks use metadata only so large trees are not hashed.
   * @param {string[]} paths @param {boolean} [trees] @param {boolean} [metadataOnly] */
  targetStamp(paths, trees = false, metadataOnly = false) {
    return JSON.stringify(paths.map((full) => {
      const dirty = this.editors(full, true)
        .map((d) => [d.uri.fsPath, d.version, hash(d.getText())]);
      let disk;
      try {
        const st = fs.statSync(full);
        if (!metadataOnly) {
          disk = st.isFile()
            ? (st.size <= 5 * 1024 * 1024 ? ["f", hashBytes(readHandleBytes(full))] : ["s", st.size])
            : ["d", trees && st.isDirectory() ? treeStamp(full, false) : ""];
        } else {
          disk = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs, trees && st.isDirectory() ? treeStamp(full, true) : ""];
        }
      } catch (error) { disk = /** @type {any} */ (error).code; }
      return [full, metadataOnly ? realPath(full) : "", disk, dirty];
    }));
  }

  /** Share only the resolution inside a single synchronous check, never
   * across a wait for approval, the lock or the editor.
   * @param {string} name @param {any} args */
  editTarget(name, args) {
    if (name === "edit_file" || name === "write_file") {
      try { return this.resolve(args.path); } catch { /* the tool reports invalid paths */ }
    }
    return undefined;
  }

  /** Bind an approval card or queued worker check to the target's state.
   * @param {string} name @param {any} args @param {any} [edit] */
  approvalStamp(name, args, edit = this.editTarget(name, args)) {
    if (name === "move_item") {
      try {
        const from = this.resolve(args.from).full;
        const to = this.resolve(args.to).full;
        const into = /[\\/]$/.test(args.to) || (fs.existsSync(to) && fs.statSync(to).isDirectory());
        return this.targetStamp([from, into ? path.join(to, path.basename(from)) : to], false, true);
      } catch { /* invalid paths fail in moveItem */ }
    }
    const metadataOnly = name !== "edit_file" && name !== "write_file";
    const paths = metadataOnly ? this.lockPaths(name, args, edit) : (edit?.full && !edit.builtin ? [edit.full] : []);
    return this.targetStamp(paths, name === "remove_item", metadataOnly);
  }

  /** @param {any} change */
  undoPaths(change) {
    return [change.path, change.moved && change.from].filter(Boolean);
  }

  /** @param {any} change */
  undoLocks(change) {
    return [...new Set([...this.undoPaths(change), ...this.undoPaths(change).map(realPath), ...(change.targets || [])])];
  }

  /** @param {any} change */
  redirected(change) {
    let targetFlipped = false;
    if (change.targets) {
      const paths = this.undoPaths(change);
      for (let i = 0; i < paths.length; i++) {
        const full = paths[i];
        const live = realPath(full);
        const expected = change.targets[i];
        if (!sameTargetPath(live, expected, full)) return true;
        if (isNetwork(live) !== isNetwork(expected)) targetFlipped = true;
      }
    }
    const anchor = change.anchor || (targetFlipped ? change.plainAnchor : null);
    if (targetFlipped && !anchor) return true;
    const checkAnchor = (/** @type {{depth: number, digest: string}} */ a, /** @type {boolean} */ plainOnly) => {
      const { depth, digest } = a;
      if (typeof digest !== "string" || !digest) return false;
      try {
        const leaf = fs.lstatSync(change.path, { bigint: true, throwIfNoEntry: false });
        if (leaf?.isSymbolicLink()) return false;
      } catch { return false; }
      const root = anchorRootAtDepth(change.path, depth);
      if (!root) return false;
      if (plainOnly) {
        const plainNow = directoryAnchor(change.path, root, true);
        return !!plainNow && plainNow.digest === digest;
      }
      const now = !targetFlipped
        ? directoryAnchor(change.path, root)
        : (directoryAnchor(change.path, root) || directoryAnchor(change.path, root, true));
      if (!now) return false;
      if (now.digest === digest) return true;
      if (targetFlipped) {
        const plainNow = directoryAnchor(change.path, root, true);
        return !!plainNow && plainNow.digest === digest;
      }
      return false;
    };
    if (change.anchor && !checkAnchor(change.anchor, false)) return true;
    // Always verify a recorded plainAnchor even when both real paths stay stable UNC, so restoring an original
    // directory with a distinct nonzero NTFS ID is blocked while ino === 0n mapped shares remain accepted.
    if (change.plainAnchor && !checkAnchor(change.plainAnchor, true)) return true;
    return false;
  }

  /** Bind a forced move to the displaced entry before the confirmation dialog.
   * @param {any} change @param {string} [collision] */
  undoStamp(change, collision = change.moved && !this.redirected(change) ? collisionStamp(change.from) : "") {
    const metadataOnly = !!(change.moved || change.removed || change.folder);
    const stamp = this.targetStamp(this.undoPaths(change), true, metadataOnly);
    return change.moved ? JSON.stringify([stamp, collision]) : stamp;
  }

  /** The first workspace folder ("" when none is open). */
  root() {
    return this.roots()[0] ?? "";
  }

  /** Every folder in the window's workspace (on disk), the first being the main one. */
  roots() {
    return (vscode.workspace.workspaceFolders || []).filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath);
  }

  /** Default Git scopes. Keep the turn's working folder, including a
   * project in another root, even if the displayed chat changes. */
  gitFolders() {
    const folder = this.location?.folder ?? this.folder;
    if (!folder) return this.roots();
    const full = this.location?.base || path.resolve(this.root(), folder);
    return this.rootOf(full) ? [full] : [];
  }

  /** Offer hint only. changes checks the actual repository each time. */
  hasGit() {
    const roots = this.gitFolders();
    if (!roots.length) return false;
    const key = roots.join("\0").toLowerCase();
    const now = Date.now();
    if (this._gitCache?.key === key && now - this._gitCache.at < 30_000) return this._gitCache.value;
    let found = false;
    for (const root of roots) {
      let dir = path.resolve(root);
      for (;;) {
        try { if (fs.existsSync(path.join(dir, ".git"))) { found = true; break; } } catch { /* unreadable parent */ }
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
      if (found) break;
    }
    this._gitCache = { key, value: found, at: now };
    return found;
  }

  /** Async counterpart of `hasGit` for non-blocking prompt construction on slow shares. */
  async hasGitAsync(/** @type {AbortSignal|undefined} */ signal = undefined) {
    const roots = this.gitFolders();
    if (!roots.length) return false;
    const key = roots.join("\0").toLowerCase();
    const now = Date.now();
    if (this._gitCache?.key === key && now - this._gitCache.at < 30_000) return this._gitCache.value;
    const has = async (/** @type {string} */ dir) => {
      signal?.throwIfAborted();
      try { await fs.promises.access(path.join(dir, ".git")); return true; } catch { return false; }
    };
    let found = false;
    for (const root of roots) {
      const top = this.rootOf(root);
      let dir = path.resolve(root);
      if (top) {
        /** @type {string[]} */
        const inside = [];
        while (within(dir, top)) {
          inside.push(dir);
          const up = path.dirname(dir);
          if (up === dir) break;
          dir = up;
        }
        if (inside.length) {
          const hits = await Promise.all(inside.map(has));
          if (hits.some(Boolean)) { found = true; break; }
        }
        if (!within(dir, top)) {
          for (;;) {
            if (await has(dir)) { found = true; break; }
            const up = path.dirname(dir);
            if (up === dir) break;
            dir = up;
          }
        }
      } else {
        for (;;) {
          if (await has(dir)) { found = true; break; }
          const up = path.dirname(dir);
          if (up === dir) break;
          dir = up;
        }
      }
      if (found) break;
    }
    signal?.throwIfAborted();
    this._gitCache = { key, value: found, at: Date.now() };
    return found;
  }

  /** The workspace folder a path is in (the innermost, if they nest), or "". @param {string} full */
  rootOf(full) {
    return this.roots().filter((root) => within(full, root)).sort((a, b) => b.length - a.length)[0] ?? "";
  }

  /**
   * Where relative paths and searches start: the working folder, or the main workspace folder. A working folder
   * in the main folder is kept relative to it; one in another workspace folder, as its full path.
   */
  base() {
    if (this.location) return this.location.base;
    const root = this.root();
    if (!root || !this.folder) return root;
    const full = path.isAbsolute(this.folder) ? path.resolve(this.folder) : path.resolve(root, this.folder);
    return this.rootOf(full) && fs.existsSync(full) ? full : root;
  }

  /** Where a search with no folder of its own looks: the working folder, or every workspace folder. */
  searchRoots() {
    return this.folder ? [this.base()].filter(Boolean) : this.roots();
  }

  /** @param {string} folder relative to the workspace folder */
  useFolder(folder) { this.folder = folder || ""; }

  /** Default parent folder for per-chat scratch folders (inside Solder's global storage). */
  defaultScratchRoot() {
    return path.join(this.context.globalStorageUri.fsPath, "scratch");
  }

  /** Configured parent folder for per-chat scratch folders, falling back to default if unset or invalid. */
  scratchRoot() {
    const custom = validScratchRoot(String(solderSettings().get("scratchFolder", "") || ""));
    return custom || this.defaultScratchRoot();
  }

  /** Per-chat scratch folder path (lazily created on first write). @param {string} chatId */
  scratchPath(chatId) {
    if (!/^[\w-]+$/.test(String(chatId || ""))) return "";
    return path.join(this.scratchRoot(), chatId);
  }

  /** Whether `full` sits inside the active chat's own scratch folder (resolving symlinks so links can't escape). @param {string} full */
  inScratch(full) {
    if (!this.scratchDir) return false;
    return within(full, this.scratchDir) && within(realPath(full), realPath(this.scratchDir));
  }

  /** A chat was deleted: remove its per-chat scratch folder from both the active and default roots. @param {string} chatId */
  removeScratch(chatId) {
    if (!/^[\w-]+$/.test(String(chatId || ""))) return;
    const roots = [...new Set([this.scratchRoot(), this.defaultScratchRoot()].map((r) => path.resolve(r)))];
    for (const root of roots) {
      fs.rmSync(path.join(root, chatId), { recursive: true, force: true });
    }
  }

  /** Bundled read-only Solder feature/tooling reference (`solder:help`). */
  solderReferencePath() {
    const extRoot = this.context?.extensionUri?.fsPath;
    if (extRoot) {
      const bundled = path.join(extRoot, "docs", "REFERENCE.md");
      if (fs.existsSync(bundled)) return bundled;
    }
    return path.resolve(__dirname, "..", "docs", "REFERENCE.md");
  }

  /** Effective Brain folder (configured `solder.brainFolder` or `<globalStorage>/brain`). */
  brainFolderRoot() {
    const custom = String(solderSettings().get("brainFolder", "") || "").trim();
    if (custom) return path.resolve(custom);
    const storage = this.context?.globalStorageUri?.fsPath;
    return storage ? path.join(path.resolve(storage), "brain") : "";
  }

  /** Refuse mutating Solder's bundled read-only reference (`solder:help`) or protected Brain files (`wiki/`, top-level `aboutme*.md`).
   * @param {{builtin?: boolean, full?: string, real?: string}} file */
  assertNotBuiltin(file) {
    if (file?.builtin) throw new ToolError("solder:help is Solder's built-in read-only reference.");
    const root = this.brainFolderRoot();
    if (!root) return;
    for (const candidate of [file?.full, file?.real]) {
      if (!candidate) continue;
      const rel = path.relative(root, path.resolve(candidate));
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const parts = rel.split(path.sep);
      const top = parts[0].toLowerCase();
      if (top === "wiki") {
        throw new ToolError("Brain wiki files are managed through brain_page and cannot be edited directly.");
      }
      if (top === "facts" || top === "sessions") {
        throw new ToolError("Legacy Brain notes in facts/ and sessions/ are read-only and cannot be edited directly.");
      }
      if (parts.length === 1 && /^aboutme.*\.md$/i.test(parts[0])) {
        throw new ToolError("About Me files in the Brain folder are protected and cannot be edited by tools.");
      }
    }
  }

  /**
   * A path as the model sees it: relative to the working folder when it's in the same workspace folder, else its
   * full path (another workspace folder, or outside). @param {string} full
   */
  shown(full) {
    const base = this.base();
    const home = base ? this.rootOf(base) || base : "";
    if (!home || !within(full, home)) {
      const ref = this.solderReferencePath();
      if (ref && path.resolve(full).toLowerCase() === path.resolve(ref).toLowerCase()) return "solder:help";
      return full;
    }
    return path.relative(base, full).split(path.sep).join("/") || ".";
  }

  /** @param {string} given @param {Map<string, string>} [reals] the configured folders' real paths, looked up once in
   * one call (problems() resolves many files in one go); a new lookup each time otherwise
   * @param {Map<string, any>|Set<string>} [walks] that one call's memo of the links on the way (see networkLink) */
  resolve(given, reals = new Map(), walks = undefined) {
    const root = this.root();
    const raw = String(given ?? "").trim().replace(/^["']|["']$/g, "");
    if (!raw) throw new ToolError(RESULTS.noPath);
    if (/^solder:(?:help|docs|reference)$/i.test(raw)) {
      const full = this.solderReferencePath();
      return { uri: vscode.Uri.file(full), full, inside: false, shown: "solder:help", builtin: true };
    }
    const full = path.resolve(this.base() || process.cwd(), raw);
    const roots = this.roots();
    // A network path can hand your Windows sign-in to that server, so only the workspace's own are opened, and those
    // in a docs or skills folder you (or your organisation) set up: compared as written, so no other server is touched.
    const shared = () => this.referenceFolders().some((folder) => isNetwork(folder) && within(full, folder));
    if (isNetwork(full) && !roots.some((folder) => within(full, folder)) && !shared()) throw new ToolError(RESULTS.networkPath);
    // Following a link reaches its target, so the links on the way are read on this PC first. The longer list of
    // folders is looked up only when the workspace's alone don't account for a network link.
    const near = [...roots, ...(this.scratchDir ? [this.scratchDir] : [])];
    const plainCache = walks instanceof Map ? undefined : (this._root || this)._plainDirs;
    /** @type {{leafSize?: number, plainInside?: boolean}} */
    const linkMeta = {};
    if (networkLink(full, near, walks, reals, plainCache, linkMeta) && networkLink(full, [...near, ...this.referenceFolders()], walks, reals, plainCache)) throw new ToolError(RESULTS.networkPath);
    // The path's real path once, and each folder's once, however many folders it's compared with.
    /** @type {string | undefined} */
    let realFull;
    let leafNative = false;
    let anyNative = false;
    const real = () => {
      if (realFull === undefined) {
        const leafHomes = new Map();
        realFull = resolvedPath(full, leafHomes);
        leafNative = leafHomes.has(full);
        anyNative = leafNative || leafHomes.has("__native__");
      }
      return realFull;
    };
    const rootReals = (this._root || this)._rootReals;
    const now = Date.now();
    const realOf = (/** @type {string} */ folder) => {
      let found = reals.get(folder);
      if (found !== undefined) return found;
      if (rootReals && roots.includes(folder)) {
        const cached = rootReals.get(folder);
        if (cached && now - cached.at < PATH_CACHE_TTL_MS) { reals.set(folder, cached.real); return cached.real; }
        found = realPath(folder);
        rootReals.set(folder, { at: now, real: found });
        reals.set(folder, found);
        return found;
      }
      reals.set(folder, found = realPath(folder));
      return found;
    };
    // Inside means inside one of the workspace's folders once links are followed: a link in it can point anywhere.
    const home = root ? roots.filter((folder) => within(full, folder) && within(real(), realOf(folder)))
      .sort((a, b) => b.length - a.length)[0] ?? "" : "";
    const inside = !!home;
    if (!inside && isNetwork(full) && !shared()) throw new ToolError(RESULTS.networkPath);
    if (!inside) {
      // Where a path really is can still be a network path that no link showed (a link to a mapped drive's letter).
      // A drive you mapped yourself keeps its own paths, as do the folders you set up.
      const drive = path.parse(full).root;
      if (isNetwork(real()) && ![...near, ...this.referenceFolders(), ...(/^[a-z]:\\$/i.test(drive) ? [drive] : [])]
        .some((folder) => within(real(), realOf(folder)))) throw new ToolError(RESULTS.networkPath);
    }
    return { uri: vscode.Uri.file(full), full, inside, real: realFull, leafNative, anyNative,
      ...(typeof linkMeta.leafSize === "number" ? { leafSize: linkMeta.leafSize } : {}),
      shown: this.shown(full), builtin: false,
      ...(this.location ? { scopeCurrent: this.location.current, scopeRootsCurrent: this.location.rootsCurrent } : {}) };
  }

  /** Async counterpart of `resolve` used by parallel read preflight, `withFolderRules`, and `workerVersionAsync` to avoid stalling the extension host.
   * @param {string} given @param {Map<string, string>} [reals] @param {Map<string, any>} [walks]
   * @param {AbortSignal} [signal] @param {(info: {full: string, leafSize?: number}) => void} [onPlainInside] */
  async resolveAsync(given, reals = new Map(), walks = undefined, signal = undefined, onPlainInside = undefined) {
    const root = this.root();
    const raw = String(given ?? "").trim().replace(/^["']|["']$/g, "");
    if (!raw) throw new ToolError(RESULTS.noPath);
    if (/^solder:(?:help|docs|reference)$/i.test(raw)) {
      const full = this.solderReferencePath();
      return { uri: vscode.Uri.file(full), full, inside: false, shown: "solder:help", builtin: true };
    }
    const full = path.resolve(this.base() || process.cwd(), raw);
    const roots = this.roots();
    const shared = () => this.referenceFolders().some((folder) => isNetwork(folder) && within(full, folder));
    if (isNetwork(full) && !roots.some((folder) => within(full, folder)) && !shared()) throw new ToolError(RESULTS.networkPath);
    const near = [...roots, ...(this.scratchDir ? [this.scratchDir] : [])];
    const plainCache = (this._root || this)._plainDirs;
    /** @type {{leafSize?: number, plainInside?: boolean}} */
    const linkMeta = {};
    if (await networkLinkAsync(full, near, walks, signal, reals, plainCache, linkMeta) && await networkLinkAsync(full, [...near, ...this.referenceFolders()], walks, signal, reals, plainCache)) throw new ToolError(RESULTS.networkPath);
    // Notify parallel read preflight as soon as lstat confirms every component inside a workspace root is a plain
    // non-symlink regular file so a slow realpath on one file never stalls sibling reads in the same batch.
    if (onPlainInside && linkMeta.plainInside && root && roots.some((folder) => within(full, folder))) {
      onPlainInside({ full, leafSize: linkMeta.leafSize });
    }
    /** @type {string | undefined} */
    let realFull;
    let leafNative = false;
    let anyNative = false;
    const real = async () => {
      if (realFull === undefined) {
        const leafHomes = new Map();
        realFull = await resolvedPathAsync(full, leafHomes, signal);
        leafNative = leafHomes.has(full);
        anyNative = leafNative || leafHomes.has("__native__");
      }
      return realFull;
    };
    const rootReals = (this._root || this)._rootReals;
    const now = Date.now();
    const realOf = async (/** @type {string} */ folder) => {
      let found = reals.get(folder);
      if (found !== undefined) return found;
      if (rootReals && roots.includes(folder)) {
        const cached = rootReals.get(folder);
        if (cached && now - cached.at < PATH_CACHE_TTL_MS) { reals.set(folder, cached.real); return cached.real; }
        found = await realPathAsync(folder, signal);
        rootReals.set(folder, { at: now, real: found });
        reals.set(folder, found);
        return found;
      }
      reals.set(folder, found = await realPathAsync(folder, signal));
      return found;
    };
    let inside = false;
    if (root) {
      const sortedRoots = roots.filter((folder) => within(full, folder)).sort((a, b) => b.length - a.length);
      for (const folder of sortedRoots) {
        if (within(await real(), await realOf(folder))) { inside = true; break; }
      }
    }
    if (!inside && isNetwork(full) && !shared()) throw new ToolError(RESULTS.networkPath);
    if (!inside) {
      const drive = path.parse(full).root;
      const r = await real();
      if (isNetwork(r)) {
        const allowed = [...near, ...this.referenceFolders(), ...(/^[a-z]:\\$/i.test(drive) ? [drive] : [])];
        let ok = false;
        for (const folder of allowed) if (within(r, await realOf(folder))) { ok = true; break; }
        if (!ok) throw new ToolError(RESULTS.networkPath);
      }
    }
    return { uri: vscode.Uri.file(full), full, inside, real: realFull, leafNative, anyNative,
      ...(typeof linkMeta.leafSize === "number" ? { leafSize: linkMeta.leafSize } : {}),
      shown: this.shown(full), builtin: false,
      ...(this.location ? { scopeCurrent: this.location.current, scopeRootsCurrent: this.location.rootsCurrent } : {}) };
  }

  /** Pure in-memory, exception-free mathematical upper bound on a regular `read_file` call's output length from its
   * known leaf byte size. Never performs filesystem calls or throws; conservatively falls back to `undefined`
   * (so callers use `maxStepChars`) when size is unknown, format may expand, or a dirty open tab matches by normalized
   * path or basename (covering junction aliases without `realpathSync`).
   * @param {{full: string, leafSize?: number} | undefined} file @param {any} args @param {number} maxStepChars */
  readUpperBound(file, args, maxStepChars) {
    try {
      if (!file || typeof file.leafSize !== "number" || file.leafSize < 0) return undefined;
      if (isOffice(file.full) || /\.(?:sqlite|sqlite3|db|db3|s3db|sl3|mdb|accdb|dat|bin)$/i.test(file.full)) return undefined;
      const fullNorm = path.resolve(file.full).toLowerCase();
      const baseNorm = path.basename(fullNorm);
      const docs = vscode.workspace.textDocuments;
      if (Array.isArray(docs)) {
        for (const d of docs) {
          if (!d || d.isClosed || !d.isDirty || d.uri?.scheme !== "file") continue;
          const docPath = typeof d.uri.fsPath === "string" ? path.resolve(d.uri.fsPath).toLowerCase() : "";
          if (!docPath) continue;
          if (docPath === fullNorm || path.basename(docPath) === baseNorm) return undefined;
        }
      }
      const leafSize = file.leafSize;
      const maxLines = Math.min(MAX_READ_LINES, leafSize + 1);
      const start = Math.max(1, Math.trunc(Number(args?.start_line) || 1));
      const maxLineNo = Math.min(leafSize + 1, start + maxLines - 1);
      const prefixTotal = start === 1
        ? (maxLines <= 9 ? maxLines * 2
          : maxLines <= 99 ? 18 + (maxLines - 9) * 3
          : maxLines <= 999 ? 288 + (maxLines - 99) * 4
          : 3888 + (maxLines - 999) * 5)
        : maxLines * (String(Math.max(1, maxLineNo)).length + 1);
      return Math.min(maxStepChars, MAX_OUTPUT_CHARS + 1024, leafSize + prefixTotal + 1024);
    } catch {
      return undefined;
    }
  }

  /**
   * Why a call needs asking about first, or null: removing anything; changes outside the workspace, to the files
   * that can make programs run (git's and VS Code's), or to what the model follows in later chats (the rules files
   * and a project's .solder folder); reading outside the workspace and your docs folders.
   */
  needsApproval(/** @type {string} */ name, /** @type {any} */ args, scope = false, /** @type {any} */ resolved = undefined) {
    if (name === "move_item") {
      // Anything that leaves the workspace (and isn't in this chat's scratch folder), or lands outside both, is asked about.
      let from, to;
      try { from = this.resolve(args.from); to = this.resolve(args.to); } catch { return null; }
      if (from.builtin || to.builtin) return null; // moveItem refuses builtin read-only reference directly
      try {
        if (/[\\/]$/.test(args.to) || fs.statSync(to.full).isDirectory()) to = this.resolve(path.join(to.full, path.basename(from.full)));
      } catch { /* destination not present */ }
      const paths = [...approvalPaths(from.full), ...approvalPaths(to.full)];
      const risky = paths.map(runsPrograms).find(Boolean);
      if (risky) return RUNS_PROGRAMS(risky);
      const fromOk = from.inside || this.inScratch(from.full);
      const toOk = to.inside || this.inScratch(to.full);
      if (!fromOk || !toOk) return args.copy ? "It copies to or from outside the workspace folder." : "It moves something into or out of the workspace folder.";
      return this.followed(paths) || null;
    }
    if (name === "read_file" || name === "symbols" || name === "problems" || name === "search") {
      if (!args.path || (name === "search" && args.docs)) return null;
      let file;
      try { file = resolved || this.resolve(args.path); } catch { return null; }
      if (file.builtin || file.inside || this.inScratch(file.full) || this.inReferenceFolder(file.full)) return null;
      // A file you attached to a message yourself (too long to send whole): reading or searching it is what you asked for.
      if ((name === "read_file" || name === "search") && this.attached.has(file.full.toLowerCase())) return null;
      return name === "search" ? "It searches outside the workspace folder, your docs folders and your skills folders."
        : "It reads a file outside the workspace folder, your docs folders and your skills folders.";
    }
    if (name === "changes" && args.path) {
      let target;
      try { target = this.resolve(args.path); } catch { return null; }
      return target.inside ? null : "It runs git in a folder outside the workspace folder.";
    }
    let target;
    try { target = resolved || this.resolve(args.path); } catch { return null; }
    if (target.builtin) return null; // write/edit/remove refuse builtin read-only reference directly
    if (name === "remove_item") {
      let what = "It deletes this file";
      try {
        if (fs.statSync(target.full).isDirectory()) {
          const { files } = measure(target.full);
          what = `It deletes this folder and the ${files.toLocaleString()} file${files === 1 ? "" : "s"} in it`;
        }
      } catch { return null; } // removeItem refuses a missing target
      const unsaved = this.dirty(target.full) ? " Its unsaved changes in the editor will be lost." : "";
      const place = target.inside ? "." : this.inScratch(target.full) ? ", in this chat's scratch folder." : ", outside the workspace folder.";
      return what + place + unsaved;
    }
    if (name !== "write_file" && name !== "edit_file") return null;
    const paths = approvalPaths(target.full, target.real, !!(target.leafNative || target.anyNative));
    const risky = paths.map(runsPrograms).find(Boolean);
    if (risky) return RUNS_PROGRAMS(risky);
    if (!target.inside && !this.inScratch(target.full)) return "It changes a file outside the workspace folder.";
    const followed = this.followed(paths);
    if (followed) return followed;
    // Solder saves what it changes: unsaved typing in that file would be saved along with it.
    if (scope) {
      try { if (fs.statSync(target.full).isDirectory()) return null; } catch { /* new target */ }
    }
    if (this.dirty(target.full)) {
      return name === "write_file"
        ? "This file has unsaved changes in the editor: write_file will replace the whole buffer and save (backed up for Undo)."
        : "This file has unsaved changes in the editor: they'll be saved along with Solder's change.";
    }
    return null;
  }

  /**
   * Why a change to this path is asked about as one the model follows in later chats, or "": a rules file (by the
   * instruction file names in the settings, in any folder), or anything in a project's .solder folder. @param {string[]} paths
   */
  followed(paths) {
    const what = followedLater(paths, plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"])));
    if (!what) return "";
    return what === PROJECT_FOLDER ? `It changes ${what}, a project's own folder: its skills and skill switches are followed in later chats.`
      : `It changes ${what}, rules the model follows in later chats.`;
  }

  /** Whether an open editor has unsaved changes in this file, or in a file inside this folder. @param {string} full */
  dirty(full) {
    return this.editors(full, true).length > 0;
  }

  /** @param {string} name @param {any} args @param {any} ctx */
  async run(name, args, ctx) {
    try {
      switch (name) {
        case "read_file": return await this.readFile(args, ctx.chat, ctx.signal, ctx);
        // Single-file outline still loads rules for its explicit input file's folder while skipping output-line parsing
        // so symbol lines ("function Get-Greeting 1–4") are never probed as paths.
        case "symbols": {
          const out = await this.symbols(args, ctx.signal, ctx.resolved);
          const parseOutput = !(args.path && !args.name);
          const explicit = args.path ? [...new Set([out?.observed?.path, String(args.path)].filter(Boolean))] : [];
          return await this.withFolderRules(out, ctx.chat, explicit, ctx.signal, !!ctx.deferRules, parseOutput, ctx.resolved);
        }
        case "changes": return await this.changes(args, ctx.signal);
        case "search": return args.docs ? await this.search(args, ctx.signal) : await this.withFolderRules(await this.search(args, ctx.signal), ctx.chat, [], ctx.signal, !!ctx.deferRules, true);
        case "find_files": return await this.findFiles(args, ctx.signal);
        case "edit_file": return await this.editFile(args, ctx.chat, ctx.edit, ctx);
        case "write_file": return await this.writeFile(args, ctx.chat, ctx.edit, ctx);
        case "remove_item": return await this.removeItem(args, ctx.chat, ctx);
        case "move_item": return await this.moveItem(args, ctx.chat, ctx);
        case "problems": return await this.problems(args);
        default: throw new ToolError(RESULTS.noTool(name));
      }
    } catch (error) {
      if (error instanceof ToolError) return { output: RESULTS.error(error.message) + (error.detail ? "\n" + error.detail : ""), summary: `${name}: ${error.message}`, failed: true };
      throw error;
    }
  }

  /** Only set on a parent run's private tools view. @type {((full:string, shown:string, start:number, text:string, output:string)=>void)|undefined} */
  observeRead;

  // ------------------------------------------------------------------ read_file --

  /** @typedef {{readHomes?:Map<string,string>, readFile?:any, readFilePromise?:Promise<any>, reason?:string|null, rules?:Map<string, Promise<boolean>>, deferRules?:boolean}} ReadContext */
  async readFile(/** @type {any} */ args, /** @type {any} */ chat, /** @type {AbortSignal | undefined} */ signal = undefined,
    /** @type {ReadContext} */ ctx = {}) {
    let file = ctx.readFile ?? (ctx.readFilePromise ? await ctx.readFilePromise : null) ?? await this.resolveAsync(args.path, ctx.readHomes, undefined, signal);
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (ctx.readHomes && this.needsApproval("read_file", args, false, file) !== (ctx.reason ?? null)) {
      return { failed: true, output: TEXTS.targetChanged, summary: "Target changed" };
    }
    checkReadRange(args);
    // Not there, and the workspace has just one file of that name: that one is read, and the result says so.
    const hits = { done: false, found: /** @type {string[]} */ ([]), stat: /** @type {import("vscode").FileStat|undefined} */ (undefined) };
    // Finish the group's synchronous admissions first so peers can start their stats together.
    if (ctx.rules) await Promise.resolve();
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    const instead = file.builtin ? null : await this.onlyOfName(file, hits, signal);
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (instead) file = instead;
    await this.mustBeFile(file, hits.done ? hits.found : undefined, hits.stat, signal);
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    const head = instead ? RESULTS.readInstead(path.basename(String(args.path).trim().replace(/^["']|["']$/g, "")), file.shown) + "\n" : "";
    const read = await this.readResolved(file, args, chat, signal, hits.stat?.size, ctx);
    return head ? { ...read, output: head + read.output } : read;
  }

  /**
   * For read_file or symbols of a path that isn't there: the one file in the workspace with that name (any case, the same
   * extension), resolved as any read is, when reading it needs no approval. null when the path is there, when there
   * are none or several, or when the path asked for is outside the workspace. Never used for a change.
   * When `hits` is given, records the found paths so a subsequent nearby() call reuses them without a second scan.
   * @param {any} file resolve()'s @param {{done: boolean, found: string[], stat?: import("vscode").FileStat}} [hits] @returns {Promise<any>}
   */
  async onlyOfName(file, hits, /** @type {AbortSignal|undefined} */ signal = undefined) {
    if (!file.inside) return null;
    try {
      const stat = await vscode.workspace.fs.stat(file.uri);
      if (hits) hits.stat = stat;
      return null;
    } catch { /* not there */ }
    const name = path.basename(file.full);
    if (!name || /[*?[\]{}]/.test(name)) return null;
    /** @type {string[]} */
    const found = [];
    const cap = hits ? NEARBY_MAX + 1 : 2;
    for (const root of this.roots()) {
      if (signal?.aborted) return null;
      try {
        const uris = await deadline(vscode.workspace.findFiles(new vscode.RelativePattern(root, caseless("**/" + name)), "**/node_modules/**", cap), NEARBY_MS);
        if (signal?.aborted) return null;
        if (!Array.isArray(uris)) return null; // it didn't answer in time: another file of that name may be there
        for (const uri of uris) {
          if (!found.some((other) => other.toLowerCase() === uri.fsPath.toLowerCase())) found.push(uri.fsPath);
        }
      } catch { return null; } // the search didn't answer: as today, the error with what it can suggest
      if (!hits && found.length > 1) return null;
      if (hits && found.length > NEARBY_MAX) break;
    }
    if (hits) { hits.done = true; hits.found = found; }
    if (found.length !== 1 || path.basename(found[0]).toLowerCase() !== name.toLowerCase()) return null;
    let other;
    try { other = this.resolve(found[0]); } catch { return null; }
    if (!other.inside || this.needsApproval("read_file", { path: other.full }) !== null) return null;
    try { if (!fs.statSync(other.full).isFile()) return null; } catch { return null; }
    return other;
  }

  /** A file can be redirected while the editor or disk is answering. Compare with admission,
   * including on providers where only a parent resolves. Never reuse the group's path memo here.
   * @param {any} file @param {ReadContext} ctx @param {AbortSignal|undefined} signal */
  async checkRead(file, ctx, signal) {
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (file.builtin || (!ctx.readHomes && !(this.location && file.inside))) return;
    const [real, current] = await Promise.all([realPathAsync(file.full, signal),
      this.location ? this.location.currentAsync(undefined, signal) : true]);
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (!current || !sameTargetPath(real, file.real, file.full) || (!file.inside && this.needsApproval("read_file", { path: file.full }, false, file) !== (ctx.reason ?? null))) {
      this._invalidatePathCaches();
      throw new ToolError(TEXTS.targetChanged);
    }
  }

  /** read_file, once the file is known to be there. @param {any} file @param {any} args @param {any} chat @param {AbortSignal} [signal] @param {number} [bytes] */
  async readResolved(file, args, chat, signal, bytes = Infinity, /** @type {ReadContext} */ ctx = {}) {
    const skill = this.readSkill(file, chat);
    if (skill) {
      await this.checkRead(file, ctx, signal);
      return skill;
    }
    /** @type {{lineCount: number, lineAt: (index: number) => {text: string}, getText: () => string}} */
    let document;
    const office = isOffice(file.full);
    const open = !office ? vscode.workspace.textDocuments?.find(d => d.uri.scheme === "file" && sameEditorPath(d.uri.fsPath, file.full) && !d.isClosed) : undefined;
    const openVersion = open ? open.version : undefined;
    const directRead = !office && !open && bytes <= 20 * 1024 * 1024;
    const needsRaw = directRead || (!office && open && !open.isDirty && bytes <= 256 * 1024);
    const rawPromise = needsRaw ? fs.promises.readFile(file.full, { signal }).catch(() => undefined) : Promise.resolve(undefined);
    // Run file bytes read and ancestor AGENTS.md metadata probes concurrently to save an entire SMB RTT.
    const [raw, rules] = await Promise.all([
      rawPromise,
      this.probeRules(file, chat, signal, ctx),
    ]);
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    const openNow = !office ? vscode.workspace.textDocuments?.find(d => d.uri.scheme === "file" && sameEditorPath(d.uri.fsPath, file.full) && !d.isClosed) : undefined;
    const sqlite = !office && isSqlite(file.full, raw);
    if (office) {
      // Word, Excel and PowerPoint as the docs index reads them, parsed off-host so large zips never stall VS Code.
      const text = await documentText(file.full, { offload: true, signal }).catch(() => null);
      if (text === null) throw new ToolError(RESULTS.notText(file.shown));
      const all = text.split(/\r\n|\r|\n/);
      document = { lineCount: all.length, lineAt: (index) => ({ text: all[index] }), getText: () => text };
    } else if (sqlite) {
      // SQLite databases inspected read-only off the extension host with a bounded deadline.
      /** @type {string | null} */
      let text;
      try {
        text = await runWorkerTask("sqliteOverview", { full: file.full }, { timeoutMs: 5_000, signal });
      } catch (error) {
        if (error instanceof WorkerAbortError || signal?.aborted) throw new ToolError(RESULTS.stopped);
        if (error instanceof WorkerTimeoutError) throw new ToolError(`${file.shown} took too long to inspect read-only (>5 s).`);
        text = null;
      }
      if (text === null) throw new ToolError(RESULTS.notText(file.shown));
      const all = text.split(/\r\n|\r|\n/);
      document = { lineCount: all.length, lineAt: (index) => ({ text: all[index] }), getText: () => text };
    } else if (directRead && !openNow && raw !== undefined) {
      // Cold read of a closed file: decode the single async read directly without openTextDocument or sync re-read.
      const decoded = decodeText(raw);
      if (decoded === null) throw new ToolError(RESULTS.notText(file.shown));
      const all = decoded.split(/\r\n|\r|\n/);
      document = { lineCount: all.length, lineAt: (index) => ({ text: all[index] }), getText: () => decoded };
    } else {
      try {
        document = openNow && !openNow.isClosed ? openNow : await vscode.workspace.openTextDocument(file.uri);
      } catch {
        throw new ToolError(RESULTS.notText(file.shown));
      }
      if (!/** @type {any} */ (document).isDirty) {
        // VS Code's copy can be behind the disk without knowing (a network drive's changes often don't reach its
        // watcher): revalidate open document identity, dirty state, and version around EVERY awaited disk read
        // (including > 256 KiB files and successive mid-read updates) so stale bytes never override a newer editor.
        const currentOpen = () => vscode.workspace.textDocuments?.find(
          (d) => d.uri.scheme === "file" && sameEditorPath(d.uri.fsPath, file.full) && !d.isClosed,
        );
        /** @type {Buffer | undefined} */
        let diskBytes;
        let stable = false;
        let closedMidRead = false;
        if (raw !== undefined && open === document && openVersion !== undefined
            && !/** @type {any} */ (document).isClosed && !/** @type {any} */ (document).isDirty
            && /** @type {any} */ (document).version === openVersion) {
          diskBytes = raw;
          stable = true;
        }
        /** After an open clean tab closes mid-read, require either a newly reopened tab or a confirmed fresh
         * post-close disk read (1 bounded retry on transient error); never substitute a pre-close sample or fall
         * through to the stale closed document buffer on persistent I/O failure. */
        const readPostClose = async () => {
          /** @type {any} */
          let lastErr = null;
          for (let tries = 0; tries < 2; tries++) {
            try {
              const bytes = await fs.promises.readFile(file.full, { signal });
              if (signal?.aborted) throw new ToolError(RESULTS.stopped);
              const reopened = currentOpen();
              if (reopened) return { reopened };
              return { bytes };
            } catch (error) {
              if (error instanceof ToolError || signal?.aborted) throw new ToolError(RESULTS.stopped);
              const reopened = currentOpen();
              if (reopened) return { reopened };
              lastErr = error;
              const code = /** @type {any} */ (error)?.code;
              if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") break;
            }
          }
          if (lastErr?.code === "ENOENT") throw new ToolError(RESULTS.missing(file.shown));
          if (lastErr?.code === "EISDIR") throw new ToolError(RESULTS.isFolder(file.shown));
          throw new ToolError(`Couldn't read ${file.shown} after the editor closed.`);
        };
        for (let attempt = 0; !stable && attempt < 3; attempt++) {
          const liveDoc = currentOpen();
          if (!liveDoc) {
            const post = await readPostClose();
            if (post.reopened) {
              document = post.reopened;
              if (/** @type {any} */ (document).isDirty) break;
              continue;
            }
            diskBytes = post.bytes;
            closedMidRead = true;
            stable = true;
            break;
          }
          document = liveDoc;
          if (/** @type {any} */ (document).isDirty) break;
          const verBefore = /** @type {any} */ (document).version;
          const sampled = await fs.promises.readFile(file.full, { signal }).catch(() => undefined);
          if (signal?.aborted) throw new ToolError(RESULTS.stopped);
          const afterDoc = currentOpen();
          if (!afterDoc) {
            const post = await readPostClose();
            if (post.reopened) {
              document = post.reopened;
              if (/** @type {any} */ (document).isDirty) break;
              continue;
            }
            diskBytes = post.bytes;
            closedMidRead = true;
            stable = true;
            break;
          }
          document = afterDoc;
          if (/** @type {any} */ (document).isDirty) break;
          if (afterDoc === liveDoc && !/** @type {any} */ (document).isClosed
              && /** @type {any} */ (document).version === verBefore) {
            diskBytes = sampled;
            stable = true;
          }
        }
        if (closedMidRead && diskBytes !== undefined) {
          const decoded = decodeText(diskBytes);
          if (decoded === null) throw new ToolError(RESULTS.notText(file.shown));
          const all = decoded.split(/\r\n|\r|\n/);
          document = { lineCount: all.length, lineAt: (index) => ({ text: all[index] }), getText: () => decoded };
        } else if (stable && !/** @type {any} */ (document).isDirty && diskBytes !== undefined) {
          let fresh = diskTextIfNewer(/** @type {any} */ (document), file.full, diskBytes);
          if (fresh === null && document.getText().includes("\uFFFD") && isWindows1252(diskBytes)) {
            fresh = decodeText(diskBytes);
          }
          if (fresh !== null) {
            const all = fresh.split(/\r\n|\r|\n/);
            document = { lineCount: all.length, lineAt: (index) => ({ text: all[index] }), getText: () => fresh };
          }
        }
      }
    }
    // Revalidate the file and pinned folders once after async I/O before returning bytes or rules.
    await this.checkRead(file, ctx, signal);
    checkReadRange(args);
    const isDirty = !office && !sqlite && Boolean(/** @type {any} */ (document).isDirty);
    const dirtyHead = isDirty ? RESULTS.readUnsaved + "\n" : "";
    const total = document.lineCount;
    if (args.start_line > total) return { output: dirtyHead + RESULTS.pastEnd(file.shown, total), summary: `Read ${file.shown} · past the end${isDirty ? " · unsaved" : ""}` };
    const start = Math.max(1, Math.min(args.start_line || 1, total));
    const endArg = args.end_line !== undefined && args.end_line !== null ? Number(args.end_line) : 0;
    let end = Math.min(total, endArg > 0 ? endArg : start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1);
    /** One to three lines asked for: long ones shown whole (up to the output cap). */
    const narrow = !!args.start_line && !!args.end_line && end - start <= NARROW_READ_LINES - 1;
    if (end < start) end = start;
    const lines = [];
    let size = 0;
    let notedLongReadable = false;
    let notedLongHuge = false;
    let clipped = false;
    // A digital signature's lines (several thousand tokens of base64) are one line here.
    const signature = SIGNED.test(document.getText())
      ? signatureBlocks(Array.from({ length: total }, (_, index) => document.lineAt(index).text)) : [];
    for (let line = start; line <= end; line++) {
      const block = signature.find(([first, last]) => line - 1 >= first && line - 1 <= last);
      if (block) {
        clipped = true;
        const note = RESULTS.signatureLeftOut(block[0] + 1, block[1] + 1);
        lines.push(note);
        size += note.length + 1;
        line = block[1] + 1;
        continue;
      }
      const rawLine = document.lineAt(line - 1).text;
      // A long line is shown by its start (minified code would swamp the chat), unless just a few lines were asked for.
      // Emit the full advice once per kind, then a compact length marker on further long lines to save tokens.
      let text;
      if (rawLine.length > LONG_LINE_CHARS && !narrow) {
        clipped = true;
        const readable = rawLine.length < MAX_OUTPUT_CHARS - 100;
        const already = readable ? notedLongReadable : notedLongHuge;
        if (readable) notedLongReadable = true; else notedLongHuge = true;
        const marker = already ? `(${rawLine.length.toLocaleString("en-US")} chars; truncated)` : RESULTS.longLine(line, rawLine.length, readable);
        text = `${line}\t${rawLine.slice(0, LONG_LINE_SHOWN)}…\n${marker}`;
      } else {
        text = `${line}\t${rawLine}`;
      }
      if (size + text.length > MAX_OUTPUT_CHARS) {
        if (lines.length) { end = line - 1; break; }
        clipped = true;
        // One line longer than the whole cap (minified code, a data file): its start only.
        lines.push(text.slice(0, MAX_OUTPUT_CHARS) + "\n" + RESULTS.longLine(line, text.length - String(line).length - 1, false));
        end = line;
        break;
      }
      lines.push(text);
      size += text.length + 1;
    }
    const partial = start > 1 || end < total;
    let output = dirtyHead + (partial ? RESULTS.readPart(start, end, total) + "\n" : "") + lines.join("\n");
    const text = document.getText();
    if (!text.length) output = dirtyHead + RESULTS.readEmpty;
    // A folder's AGENTS.md rides along as `keep` (or deferred to Engine._batch for parallel reads so peers never stall).
    let agents = "";
    /** @type {{key: string, file: string, shown: string, text: string}[] | undefined} */
    let pendingRules;
    let selfRuleKey = "";
    if (ctx.deferRules) {
      const prepared = await this.prepareDeferredRules(file, chat, rules, signal, ctx);
      pendingRules = prepared.rules.length ? prepared.rules : undefined;
      selfRuleKey = prepared.selfKey;
    } else {
      agents = await this.nestedAgents(file, chat, rules, signal, ctx);
    }
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (!office && !sqlite) this.observeRead?.(file.full, file.shown, start, text, output);
    return { output, observed: { path: file.shown, start, end, total, partial, clipped,
      extracted: office || sqlite }, summary: `Read ${file.shown}` + (partial ? ` · lines ${start}–${end} of ${total}` : ` · ${total} lines`) + (isDirty ? " · unsaved" : ""),
      ...(agents ? { keep: agents } : {}),
      ...(pendingRules ? { pendingRules } : {}),
      ...(selfRuleKey ? { selfRuleKey } : {}) };
  }

  /**
   * A skill's file, read: always whole (a range asked for is ignored), without line numbers, and as `keep`, so
   * it stays in the chat when the result is cut. A skill the chat already holds, word
   * for word, isn't sent again. null when the file isn't a skill (or has nothing in it to follow): read as a file.
   * @param {string | {full: string, real?: string}} fileOrFull @param {any} chat @returns {{output: string, summary: string, keep?: string, observed?: any} | null}
   */
  readSkill(fileOrFull, chat) {
    const full = typeof fileOrFull === "string" ? fileOrFull : fileOrFull.full;
    const knownReal = typeof fileOrFull === "string" ? "" : (fileOrFull.real || "");
    // Fast-path: non-skill filenames (e.g. .ps1, .js, .ts) skip skillsFolders() and realPath() completely!
    // When knownReal is present from resolve(), it already followed any link so checking its basename is exact.
    const checkName = knownReal || full;
    if (knownReal && !skills.isSkillFile(path.basename(checkName))) return null;
    if (!knownReal) {
      const real = realPath(full);
      if (!skills.isSkillFile(path.basename(real))) return null;
      const folders = this.skillsFolders();
      if (!folders.length || !skills.isSkill(folders.map(realPath), real)) return null;
      const skill = skills.readSkill(real);
      if (!skill.text) return null;
      return this._formatSkillRead(full, chat, skill);
    }
    const folders = this.skillsFolders();
    if (!folders.length) return null;
    if (!skills.isSkill(folders.map(realPath), knownReal)) return null;
    const skill = skills.readSkill(knownReal);
    if (!skill.text) return null;
    return this._formatSkillRead(full, chat, skill);
  }

  /** @param {string} full @param {any} chat @param {{name: string, when: string, text: string, cut?: boolean}} skill */
  _formatSkillRead(full, chat, skill) {
    const keep = RESULTS.skillText(skill.name, skill.when, skill.text);
    const since = chat?.compaction?.through ?? 0;
    // A result an Assist carry-over had to leave out isn't in the chat the model has: the skill goes again.
    const leftOut = new Set(chat?.assist?.leftOut || []);
    const held = (chat?.messages || []).slice(since).some((/** @type {any} */ m) => m.role === "tool" && !leftOut.has(m.tool_call_id) && String(m.meta?.keep ?? "").includes(keep));
    if (held) return { output: RESULTS.skillAgain(skill.name), summary: `Skill ${skill.name} · already in this chat` };
    return { observed: { path: this.shown(full), clipped: !!skill.cut }, output: RESULTS.skillRead(skill.name, skill.cut ? skills.MAX_SKILL_CHARS : 0), summary: `Read the skill ${skill.name}`, keep };
  }

  /**
   * Whether the project's skills folder is really inside the project: <project>\.solder\skills, links followed. A
   * junction or link there that leads somewhere else would make that place readable without asking (a skills folder
   * is), so it isn't used, as a rules file that's a link out isn't.
   */
  ownProjectSkills(/** @type {Map<string,string>|undefined} */ homes = undefined) {
    if (!this.projectSkills) return false;
    try {
      const project = path.dirname(path.dirname(this.projectSkills));
      const real = realPath(this.projectSkills);
      const home = homes?.get(project) ?? realPath(project);
      return real.toLowerCase() !== home.toLowerCase() && within(real, home);
    } catch { return false; }
  }

  /** The skills folders from the settings (or the list given) that exist, as full paths. @param {unknown} [given] */
  skillsFolders(given) {
    // Your own and your organization's, then the project's (when the chat is in one): a given list is just itself.
    const raw = given ?? [...(solderSettings().get("skillsFolders", []) || []), ...(this.ownProjectSkills() ? [this.projectSkills] : [])];
    return this.skillPaths(raw).filter(full => {
      try { return fs.statSync(full).isDirectory(); } catch { return false; }
    });
  }

  /** Configured paths only. A display worker can do its own disk checks.
   * @param {unknown} raw */
  skillPaths(raw) {
    /** @type {string[]} */
    const out = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      const given = typeof item === "string" ? item : item && typeof item === "object" ? String(item.path ?? "") : "";
      if (!given.trim()) continue;
      const full = path.resolve(given.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
      if (!out.some((folder) => folder.toLowerCase() === full.toLowerCase())) out.push(full);
    }
    return out;
  }

  /** Async counterpart of `ownProjectSkills`. @param {Map<string,string>} [homes] */
  async ownProjectSkillsAsync(homes = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
    if (!this.projectSkills) return false;
    try {
      const project = path.dirname(path.dirname(this.projectSkills));
      const real = await realPathAsync(this.projectSkills, signal);
      const home = homes?.get(project) ?? await realPathAsync(project, signal);
      return real.toLowerCase() !== home.toLowerCase() && within(real, home);
    } catch { return false; }
  }

  /** Async counterpart of `skillsFolders`. @param {unknown} [given] */
  async skillsFoldersAsync(given) {
    const raw = given ?? [...(solderSettings().get("skillsFolders", []) || []), ...((await this.ownProjectSkillsAsync()) ? [this.projectSkills] : [])];
    const paths = this.skillPaths(raw);
    if (!paths.length) return [];
    const checks = await Promise.all(paths.map(async (full) => {
      try { return (await fs.promises.stat(full)).isDirectory(); } catch { return false; }
    }));
    return paths.filter((_, i) => checks[i]);
  }

  /**
   * The skills the model is told about: in the skills folders, the organisation's first, the project's last.
   * @param {boolean} [withProject] false for your own and your organization's alone (Settings lists those)
   */
  skills(withProject = true, /** @type {Map<string,string>|undefined} */ homes = undefined) {
    // listSkills already skips unavailable folders on readdir.
    const paths = solderSettings().get("skillsFolders", []) || [];
    const project = withProject && this.ownProjectSkills(homes) ? [this.projectSkills] : [];
    return skills.listSkills(this.skillPaths([...(Array.isArray(paths) ? paths : []), ...project]));
  }

  /** Async counterpart of `skills`, using `skills.listSkillsAsync`. @param {boolean} [withProject] @param {Map<string,string>} [homes] */
  async skillsAsync(withProject = true, homes = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
    const paths = solderSettings().get("skillsFolders", []) || [];
    const project = withProject && (await this.ownProjectSkillsAsync(homes, signal)) ? [this.projectSkills] : [];
    const all = this.skillPaths([...(Array.isArray(paths) ? paths : []), ...project]);
    signal?.throwIfAborted();
    return all.length ? skills.listSkillsAsync(all, signal) : [];
  }

  async probeRules(/** @type {any} */ file, /** @type {any} */ chat, /** @type {AbortSignal|undefined} */ signal = undefined,
    /** @type {ReadContext} */ ctx = {}) {
    const root = this.rootOf(file.full);
    if (!file.inside || !root || !chat) return [];
    // Reading a rules file directly already returns its content: mark it seen without duplicating it into keep.
    // A read never resends rules the chat already holds, and skips folders already probed negative in this turn.
    const negSet = this._negRuleSet(chat);
    const seen = new Set(Array.isArray(chat.agentsSeen) ? chat.agentsSeen : []);
    const candidates = ruleCandidates(file.full, root, ruleNames(), undefined, seen)
      .filter((c) => !negSet?.has(c.key));
    if (!candidates.length) return [];
    // Probe in small groups off-host without waiting on earlier parallel reads (Engine._batch orders rule claims).
    const found = [];
    for (let i = 0; i < candidates.length; i += 4) {
      if (signal?.aborted) return [];
      const group = candidates.slice(i, i + 4);
      const exists = await Promise.all(group.map(({ file: ruleFile, key }) => {
        const pending = ctx.rules?.get(ruleFile);
        if (pending) return pending;
        const probe = probeRuleFileAsync(ruleFile, negSet, key).finally(() => ctx.rules?.delete(ruleFile));
        ctx.rules?.set(ruleFile, probe);
        return probe;
      }));
      found.push(...group.filter((_, j) => exists[j]));
    }
    return found;
  }

  /** Verify ownership and read candidate rule texts asynchronously without mutating `chat.agentsSeen` yet.
   * Used for parallel `read_file` batches so peers finish and tick off immediately while Engine._batch claims rules in request order. */
  async prepareDeferredRules(/** @type {any} */ file, /** @type {any} */ chat, /** @type {ReturnType<typeof ruleCandidates>} */ found,
    /** @type {AbortSignal|undefined} */ signal = undefined, /** @type {ReadContext} */ ctx = {}) {
    const root = this.rootOf(file.full);
    if (!file.inside || !root || !chat || !found.length) return { rules: [], selfKey: "" };
    const home = ctx.readHomes?.get(root);
    const seen = new Set(Array.isArray(chat.agentsSeen) ? chat.agentsSeen : []);
    const eligible = found.filter((rule) => !seen.has(rule.key));
    if (!eligible.length) return { rules: [], selfKey: "" };
    const checks = await Promise.all(eligible.map((rule) => ownFileAsync(rule.file, root, home, signal)));
    const owned = eligible.filter((_, i) => checks[i]);
    const selfKey = file.full.toLowerCase();
    const hasSelf = owned.some((rule) => rule.key === selfKey);
    const others = owned.filter((rule) => rule.key !== selfKey);
    const texts = await Promise.all(others.map((rule) => ruleTextAsync(rule.file)));
    return {
      rules: others.map((rule, i) => ({ ...rule, text: texts[i] })),
      selfKey: hasSelf ? selfKey : "",
    };
  }

  /** Commit deferred subfolder rules onto a settled parallel call strictly in request order inside Engine._batch.
   * `delivered: false` (batchLimit overflow or budget truncation) still attaches ancestor `pendingRules` into `keep`,
   * never marks `selfRuleKey` as seen, and records `selfRuleKey` in `staleRuleKeys` so later siblings in the same
   * batch drop any pre-growth pending snapshot for that rule file instead of marking obsolete text seen.
   * @param {any} chat @param {any} result @param {{delivered?: boolean, staleRuleKeys?: Set<string>}} [options] */
  commitPendingRules(chat, result, { delivered = true, staleRuleKeys = undefined } = {}) {
    if (!chat || !result) return;
    if (result.selfRuleKey) {
      if (delivered) {
        chat.agentsSeen = Array.isArray(chat.agentsSeen) ? chat.agentsSeen : [];
        if (!chat.agentsSeen.includes(result.selfRuleKey)) chat.agentsSeen.push(result.selfRuleKey);
      } else {
        staleRuleKeys?.add(result.selfRuleKey);
      }
      delete result.selfRuleKey;
    }
    if (Array.isArray(result.pendingRules) && result.pendingRules.length) {
      const usable = staleRuleKeys?.size
        ? result.pendingRules.filter((/** @type {any} */ r) => !staleRuleKeys.has(r.key))
        : result.pendingRules;
      if (usable.length) {
        const { notes } = giveRules(usable, chat, result.pendingRulesMax);
        if (notes) result.keep = [result.keep, notes].filter(Boolean).join("\n\n");
      }
      delete result.pendingRules;
      delete result.pendingRulesMax;
    }
  }

  /** The first read in a folder with its own AGENTS.md brings that file along (the nearest one wins). */
  async nestedAgents(/** @type {any} */ file, /** @type {any} */ chat, /** @type {ReturnType<typeof ruleCandidates>|undefined} */ probes = undefined,
    /** @type {AbortSignal|undefined} */ signal = undefined, /** @type {ReadContext} */ ctx = {}) {
    const root = this.rootOf(file.full);
    if (!file.inside || !root || !chat) return "";
    const found = probes ?? await this.probeRules(file, chat, signal, ctx);
    if (!found.length) return "";
    const home = ctx.readHomes?.get(root);
    const seen = new Set(Array.isArray(chat.agentsSeen) ? chat.agentsSeen : []);
    const eligible = found.filter((rule) => !seen.has(rule.key));
    if (!eligible.length) return "";
    const checks = await Promise.all(eligible.map((rule) => ownFileAsync(rule.file, root, home, signal)));
    const rules = eligible.filter((_, i) => checks[i]);
    const selfKey = file.full.toLowerCase();
    if (rules.some((rule) => rule.key === selfKey)) {
      chat.agentsSeen = Array.isArray(chat.agentsSeen) ? chat.agentsSeen : [];
      if (!chat.agentsSeen.includes(selfKey)) chat.agentsSeen.push(selfKey);
    }
    const others = rules.filter((rule) => rule.key !== selfKey);
    const texts = await Promise.all(others.map((rule) => ruleTextAsync(rule.file)));
    return giveRules(others.map((rule, i) => ({ ...rule, text: texts[i] })), chat).notes;
  }

  /**
   * A search or symbols result, with the folder rules of the files it names that this chat hasn't been given (at most
   * MAX_RULES_A_RESULT of them: a broad search would bring many; the rest come before a change, see rulesFirst).
   * Runs asynchronously with per-turn negative probe caching so broad searches over SMB never stall the Extension Host.
   * @param {any} result @param {any} chat @param {string[]} first paths to take first (the file a symbols call named)
   * @param {AbortSignal} [signal]
   */
  async withFolderRules(result, chat, first, signal, deferRules = false, parseOutput = true, preResolved = undefined) {
    if (!result || result.failed || !chat) return result;
    const names = ruleNames();
    const seen = new Set(Array.isArray(chat.agentsSeen) ? chat.agentsSeen : []);
    const negSet = this._negRuleSet(chat);
    /** @type {{key: string, file: string, shown: string, text: string}[]} */
    const rules = [];
    const folders = new Set();
    // Share only within this result, never with a later read or mutation.
    const reals = new Map(), walks = new Map(), checked = new Set();
    const base = this.base() || process.cwd();
    let unseen = 0;
    const sources = parseOutput ? [...first, ...namedPaths(String(result.output ?? ""))] : [...first];
    for (const given of sources) {
      if (signal?.aborted || folders.size >= 100 || unseen >= MAX_RULES_A_RESULT) break;
      let file;
      // Skip siblings only after verifying an actual workspace file in that
      // logical folder. A missing name or outside link must not mask the next hit.
      const raw = given.trim().replace(/^["']|["']$/g, "");
      const logicalFull = path.resolve(base, raw);
      if (folders.has(path.dirname(logicalFull).toLowerCase())) continue;
      if (preResolved && preResolved.full && preResolved.full.toLowerCase() === logicalFull.toLowerCase()) {
        file = preResolved;
      } else {
        try { file = await this.resolveAsync(given, reals, walks, signal); } catch { continue; }
      }
      const root = this.rootOf(file.full);
      const folder = path.dirname(file.full).toLowerCase();
      if (!file.inside || !root || folders.has(folder)) continue;
      if (!(preResolved && file === preResolved && typeof file.leafSize === "number")) {
        try { if (!(await fs.promises.stat(file.full)).isFile()) continue; } catch { continue; }
      }
      if (signal?.aborted) break;
      folders.add(folder);
      const candidates = ruleCandidates(file.full, root, names, checked, seen).filter((c) => !negSet?.has(c.key));
      if (!candidates.length) continue;
      const home = reals.get(root);
      const exists = await Promise.all(candidates.map((c) => probeRuleFileAsync(c.file, negSet, c.key)));
      const found = candidates.filter((_, i) => exists[i]);
      for (const rule of found) {
        if (rules.some((other) => other.key === rule.key)) continue;
        if (seen.has(rule.key) || unseen >= MAX_RULES_A_RESULT) continue;
        if (!(await ownFileAsync(rule.file, root, home, signal))) continue;
        const text = await ruleTextAsync(rule.file);
        rules.push({ ...rule, text });
        if (text) unseen++;
      }
    }
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (rules.length && this.location && !(await this.location.currentAsync(undefined, signal))) throw new ToolError(TEXTS.targetChanged);
    if (deferRules) {
      return rules.length ? { ...result, pendingRules: rules, pendingRulesMax: MAX_RULES_A_RESULT } : result;
    }
    const { notes } = giveRules(rules, chat, MAX_RULES_A_RESULT);
    return notes ? { ...result, keep: [result.keep, notes].filter(Boolean).join("\n\n") } : result;
  }

  /**
   * Before a change (edit, write, a move's destination) in a folder whose rules the model hadn't seen when it wrote
   * the call: the change isn't made, and the rules come back (marked given), so the call is made again with them.
   * Rules given earlier in the same reply count as unseen: that reply's calls were written before them. Rules the
   * chat's record says were given are given, even if compaction has since summarised them (no loop). null: go ahead.
   * @param {any} file resolve()'s @param {any} chat
   */
  rulesFirst(file, chat) {
    const root = this.rootOf(file.full);
    if (!chat || !file.inside || !root) return null;
    // The rules file being changed isn't one to read first.
    const rules = folderRules(file.full, root, ruleNames()).filter((rule) => rule.key !== file.full.toLowerCase());
    const { notes, fresh, pending } = giveRules(rules, chat);
    if (!fresh.length && !pending.length) return null;
    return { output: RESULTS.error(RESULTS.rulesFirst(file.shown, [...fresh, ...pending], fresh.length > 0, pending.length > 0)),
      summary: `Not changed yet: ${file.shown} · its folder's rules first`, failed: true, ...(notes ? { keep: notes } : {}) };
  }

  /** Async counterpart of `rulesFirst` with parallel negative-cached ancestor probes so edits don't block synchronously on SMB.
   * @param {any} file @param {any} chat @param {AbortSignal} [signal] @param {any} [ctx] */
  async rulesFirstAsync(file, chat, signal = undefined, ctx = undefined) {
    const root = this.rootOf(file.full);
    if (!chat || !file.inside || !root) return null;
    const negSet = ctx?.waitedApproval ? null : this._negRuleSet(chat);
    const selfKey = file.full.toLowerCase();
    const reply = currentReply(chat);
    const inReply = reply ? GIVEN_IN_REPLY.get(reply) : undefined;
    const seen = new Set(Array.isArray(chat.agentsSeen) ? chat.agentsSeen : []);
    const candidates = ruleCandidates(file.full, root, ruleNames()).filter((c) => c.key !== selfKey);
    /** @type {{key: string, file: string, shown: string, text?: string}[]} */
    const rules = [];
    // Candidates already given in this same reply still count as pending without touching disk.
    const toProbe = [];
    for (const c of candidates) {
      if (seen.has(c.key)) {
        if (inReply?.has(c.key)) rules.push(c);
        continue;
      }
      if (negSet?.has(c.key)) continue;
      toProbe.push(c);
    }
    if (toProbe.length) {
      const exists = await Promise.all(toProbe.map((c) => probeRuleFileAsync(c.file, negSet, c.key)));
      const found = toProbe.filter((_, i) => exists[i]);
      if (found.length) {
        const ownedChecks = await Promise.all(found.map((c) => ownFileAsync(c.file, root, undefined, signal)));
        const owned = found.filter((_, i) => ownedChecks[i]);
        const texts = await Promise.all(owned.map((c) => ruleTextAsync(c.file)));
        for (let i = 0; i < owned.length; i++) rules.push({ ...owned[i], text: texts[i] });
      }
    }
    if (!rules.length) return null;
    const { notes, fresh, pending } = giveRules(rules, chat);
    if (!fresh.length && !pending.length) return null;
    return { output: RESULTS.error(RESULTS.rulesFirst(file.shown, [...fresh, ...pending], fresh.length > 0, pending.length > 0)),
      summary: `Not changed yet: ${file.shown} · its folder's rules first`, failed: true, ...(notes ? { keep: notes } : {}) };
  }

  // -------------------------------------------------------------------- symbols --

  /** The outline, or (with a name) its definition or references. */
  async symbols(/** @type {any} */ args, /** @type {AbortSignal} */ signal, /** @type {any} */ resolved = undefined) {
    // A path that isn't there, and the workspace has just one file of that name: that one is looked at, as read_file
    // does, and the result says so (it only looks, so nothing can land in the wrong file).
    /** @type {string[] | undefined} */
    let sameName;
    /** @type {import("vscode").FileStat | undefined} */
    let knownStat;
    let file = args.path ? (resolved || this.resolve(args.path)) : null;
    if (file) {
      const hits = { done: false, found: /** @type {string[]} */ ([]), stat: /** @type {import("vscode").FileStat | undefined} */ (undefined) };
      const instead = await this.onlyOfName(file, hits, signal);
      if (instead) {
        const done = await this.symbols({ ...args, path: instead.full }, signal, instead);
        const asked = path.basename(String(args.path).trim().replace(/^["']|["']$/g, ""));
        return { ...done, output: RESULTS.readInstead(asked, instead.shown) + "\n" + done.output };
      }
      if (hits.done) sameName = hits.found;
      knownStat = hits.stat;
    }
    if (!args.name) {
      if (!args.path) throw new ToolError(RESULTS.symbolsNeedsPath);
      return this.outline(args, sameName, signal, file, knownStat);
    }
    const find = args.find ?? "definition";
    if (find !== "definition" && find !== "references") throw new ToolError(RESULTS.badFind);
    const name = plainName(String(args.name));
    /** @type {string[]} other places the name is declared, when none was given */
    let others = [];
    let otherDefinitionsClipped = false;
    const fromIndex = !args.path;
    if (!args.path) {
      // No file given: VS Code's workspace symbols find where the name is declared.
      const found = await deadline(vscode.commands.executeCommand("vscode.executeWorkspaceSymbolProvider", name), LOOKUP_MS);
      // TypeScript's workspace symbols name functions with their parentheses ("parseRow()").
      const all = (Array.isArray(found) ? found : []).filter((s) => typeof s?.name === "string"
        && s.name.replace(/\s*\(.*\)$/, "") === name && s.location?.uri?.scheme === "file");
      const exact = all.filter((s, i) => all.findIndex((o) => o.location.uri.toString() === s.location.uri.toString()
        && o.location.range.start.line === s.location.range.start.line) === i);
      if (!exact.length) return this.textFallback(name, find, signal);
      // Declared in several places: every definition (up to the cap), or the first's uses with the others named.
      if (exact.length > 1 && find === "definition") return this.definitions(name, exact.map((s) => s.location));
      otherDefinitionsClipped = exact.length > MAX_DEFINITIONS + 1;
      if (exact.length > 1) others = exact.slice(1, 1 + MAX_DEFINITIONS).map((s) => `${this.shown(s.location.uri.fsPath)} ${s.location.range.start.line + 1}`);
      args = { ...args, path: exact[0].location.uri.fsPath, line: exact[0].location.range.start.line + 1 };
    }
    file = fromIndex ? this.resolve(args.path) : (file || this.resolve(args.path));
    if (fromIndex && !this.mayRead(file.full)) {
      return { observed: { incomplete: true }, output: `${file.shown} ${args.line || 1} ${RESULTS.outsideNotShown}`, summary: `Looked up ${name}` };
    }
    await this.mustBeFile(file, sameName, knownStat, signal);
    let document;
    try { document = await vscode.workspace.openTextDocument(file.uri); } catch { throw new ToolError(RESULTS.notText(file.shown)); }
    const symbols = await this.symbolsOf(document, signal); // also gives a cold language server its moment
    // No language support: Solder's own outline of the text knows where a function or block starts and ends.
    if (!symbols.length && find === "definition") {
      const own = this.textDefinitions(name, [{ full: file.full, document }]);
      if (own) return own;
    }
    const position = positionOf(document, symbols, name, args.line);
    // Not in the file given: keep external/scratch misses scoped to that origin; workspace files still recover across workspace.
    if (!position) {
      // The index named a file the name isn't in (it's behind an edit): text matches, not another lookup.
      if (fromIndex) return this.textMatches(name, signal);
      if (!file.inside) return this.textFallback(name, find, signal, { file, document });
      const elsewhere = await this.symbols({ name, find }, signal);
      return { ...elsewhere, output: RESULTS.notInFile(name, file.shown) + "\n\n" + elsewhere.output };
    }
    const checkAmbiguous = !fromIndex && !args.line;
    const usedLine = position.line + 1;
    const allMatchLines = checkAmbiguous ? matchingLinesOf(document, name) : [];
    const allOtherLines = checkAmbiguous ? allMatchLines.filter((l) => l !== usedLine) : [];
    const origin = { file, document };
    if (find === "definition") {
      const found = locations(await deadline(vscode.commands.executeCommand("vscode.executeDefinitionProvider", document.uri, position), LOOKUP_MS, signal));
      if (!found.length) {
        const fb = await this.textFallback(name, find, signal, origin);
        return allOtherLines.length ? { ...fb, output: fb.output + "\n\n" + RESULTS.otherOccurrences(name, file.shown, usedLine, allOtherLines) } : fb;
      }
      const defs = await this.definitions(name, found, document, signal);
      return allOtherLines.length
        ? { ...defs, output: defs.output + "\n\n" + RESULTS.otherOccurrences(name, file.shown, usedLine, allOtherLines) }
        : defs;
    }
    const [rawRefs, rawDefs] = await Promise.all([
      deadline(vscode.commands.executeCommand("vscode.executeReferenceProvider", document.uri, position), LOOKUP_MS, signal),
      deadline(vscode.commands.executeCommand("vscode.executeDefinitionProvider", document.uri, position), LOOKUP_MS, signal).catch(() => []),
    ]);
    const found = locations(rawRefs);
    if (!found.length) {
      const fb = await this.textFallback(name, find, signal, origin);
      return allOtherLines.length ? { ...fb, output: fb.output + "\n\n" + RESULTS.otherOccurrences(name, file.shown, usedLine, allOtherLines) } : fb;
    }
    const uses = await this.references(name, found, signal, locations(rawDefs, true), document);
    const notes = [];
    if (checkAmbiguous) {
      const inFound = new Set(found.filter((p) => sameFileUri(p.uri, document.uri)).map((p) => p.range.start.line + 1));
      const otherLines = allMatchLines.filter((l) => l !== usedLine && !inFound.has(l));
      if (otherLines.length) notes.push(RESULTS.otherOccurrences(name, file.shown, usedLine, otherLines));
    }
    if (others.length) notes.push(RESULTS.alsoDefined(name, others));
    return notes.length ? { ...uses, observed: { ...uses.observed, clipped: otherDefinitionsClipped || uses.observed.clipped }, output: uses.output + "\n\n" + notes.join("\n\n") } : uses;
  }

  /** A file the model may see without asking: in the workspace, this chat's scratch folder, a docs/skills folder, or an attached file (as read_file's approval). @param {string} full */
  mayRead(full) {
    let file;
    try { file = this.resolve(full); } catch { return false; }
    return file.inside || this.inScratch(file.full) || this.inReferenceFolder(file.full) || this.attached.has(file.full.toLowerCase());
  }

  /** The docs and skills folders: places set up by you or your organisation, which the model reads without asking. */
  referenceFolders() {
    return [...this.docsFolders().map((folder) => folder.path), ...this.skillsFolders()];
  }

  /** Whether a path is in one of the docs or skills folders (by its real path, so a junction can't lead out). @param {string} full */
  inReferenceFolder(full) {
    const real = realPath(full);
    return this.referenceFolders().some((folder) => within(real, realPath(folder)));
  }

  /** Definitions with their code (the whole symbol when VS Code knows its extent, capped). */
  async definitions(/** @type {string} */ name, /** @type {{uri: vscode.Uri, range: vscode.Range}[]} */ found, /** @type {vscode.TextDocument | null} */ originDoc = null, /** @type {AbortSignal | undefined} */ signal = undefined) {
    const blocks = [];
    const observed = { clipped: found.length > MAX_DEFINITIONS, incomplete: false };
    for (const place of found.slice(0, MAX_DEFINITIONS)) {
      const shown = this.shown(place.uri.fsPath);
      if (place.uri.scheme !== "file") { observed.incomplete = true; blocks.push(`${shown} ${place.range.start.line + 1}`); continue; }
      const sameOrigin = sameFileUri(place.uri, originDoc?.uri);
      if (!sameOrigin && !this.mayRead(place.uri.fsPath)) { observed.incomplete = true; blocks.push(`${shown} ${place.range.start.line + 1} ` + RESULTS.outsideNotShown); continue; }
      let document = sameOrigin ? originDoc : null;
      if (!document) {
        try { document = await vscode.workspace.openTextDocument(place.uri); } catch { observed.incomplete = true; blocks.push(`${shown} ${place.range.start.line + 1} ` + RESULTS.previewUnavailable); continue; }
      }
      const extent = enclosing(await this.symbolsOf(document, signal), place.range.start.line) ?? place.range;
      const first = Math.min(extent.start.line, place.range.start.line);
      const last = Math.min(Math.max(extent.end.line, place.range.end.line), document.lineCount - 1);
      const end = Math.min(last, first + MAX_DEFINITION_LINES - 1);
      const lines = [];
      let size = 0;
      let cut = end < last;
      for (let line = first; line <= end; line++) {
        const text = `${line + 1}\t${document.lineAt(line).text}`;
        if (size + text.length > MAX_DEFINITION_CHARS) { lines.push(text.slice(0, Math.max(200, MAX_DEFINITION_CHARS - size))); cut = true; break; }
        lines.push(text);
        size += text.length + 1;
      }
      observed.clipped ||= cut;
      blocks.push(`${shown} ${first + 1}–${last + 1}:\n${lines.join("\n")}` + (cut ? "\n" + RESULTS.definitionCut : ""));
    }
    return { observed, output: RESULTS.definitions(name, found.length) + "\n\n" + blocks.join("\n\n"),
      summary: `Definition of ${short(name)} · ${found.length === 1 ? this.shown(found[0].uri.fsPath) : found.length + " places"}` };
  }

  /**
   * Every location, grouped cleanly per file and line while preserving exact per-range occurrence counts.
   * Declarations are filtered and references deduplicated by exact source range (never collapsed by file+line).
   * When `defLocs` (from VS Code's definition provider) identifies declaration hit(s) among `found`, labels hits
   * `[declaration]` / `[reference]` (with 1-based columns when multiple hits share a line); otherwise keeps a neutral
   * location list without guessing from line text. Never appends unrelated workspace text matches when semantic LSP
   * references succeeded.
   */
  async references(/** @type {string} */ name, /** @type {{uri: vscode.Uri, range: vscode.Range}[]} */ found, /** @type {AbortSignal} */ signal, /** @type {{uri: vscode.Uri, range: vscode.Range}[]} */ defLocs = [], /** @type {vscode.TextDocument | null} */ originDoc = null) {
    const defExactKeys = new Set();
    const defStartKeys = new Set();
    const defStartOnlyKeys = new Set();
    for (const place of defLocs) {
      defExactKeys.add(locationRangeKey(place.uri, place.range));
      const startKey = locationStartKey(place.uri, place.range);
      defStartKeys.add(startKey);
      if (!place.range?.end || (place.range.end.line === place.range.start.line && (place.range.end.character ?? 0) === (place.range.start.character ?? 0))) {
        defStartOnlyKeys.add(startKey);
      }
    }
    const isDeclaration = (/** @type {{uri: vscode.Uri, range: vscode.Range}} */ place) => {
      if (defExactKeys.has(locationRangeKey(place.uri, place.range))) return true;
      const startKey = locationStartKey(place.uri, place.range);
      if (!place.range?.end) return defStartKeys.has(startKey);
      return defStartOnlyKeys.has(startKey);
    };
    const seenRanges = new Set();
    /** @type {Map<string, {uri: vscode.Uri, lines: Map<number, {col: number, isDecl: boolean}[]>}>} */
    const files = new Map();
    let count = 0;
    let declCount = 0;
    for (const place of found) {
      if (!place?.uri || !place?.range?.start) continue;
      const rKey = locationRangeKey(place.uri, place.range);
      if (seenRanges.has(rKey)) continue;
      seenRanges.add(rKey);
      const fileKey = uriFileKey(place.uri);
      let entry = files.get(fileKey);
      if (!entry) { entry = { uri: place.uri, lines: new Map() }; files.set(fileKey, entry); }
      const line = place.range.start.line;
      const col = place.range.start.character ?? 0;
      const isDecl = isDeclaration(place);
      let lineHits = entry.lines.get(line);
      if (!lineHits) { lineHits = []; entry.lines.set(line, lineHits); }
      lineHits.push({ col, isDecl });
      count++;
      if (isDecl) declCount++;
    }
    const observed = { clipped: false, incomplete: false };
    const labelHits = declCount > 0;
    const out = [];
    let shownHits = 0;
    // Open only files that actually contribute to the first MAX_REFERENCES displayed preview lines.
    for (const { uri, lines } of files.values()) {
      if (out.length >= MAX_REFERENCES || signal?.aborted) break;
      const sameOrigin = sameFileUri(uri, originDoc?.uri);
      const allowed = uri.scheme === "file" && (sameOrigin || this.mayRead(uri.fsPath));
      const outside = uri.scheme === "file" && !allowed;
      let document = sameOrigin ? originDoc : null;
      if (!document && allowed) {
        try { document = await vscode.workspace.openTextDocument(uri); } catch { /* preview unavailable */ }
      }
      for (const [line, lineHits] of [...lines.entries()].sort(([a], [b]) => a - b)) {
        if (out.length >= MAX_REFERENCES) break;
        lineHits.sort((a, b) => a.col - b.col);
        let tag = "";
        if (lineHits.length === 1) {
          tag = labelHits ? (lineHits[0].isDecl ? " [declaration]" : " [reference]") : "";
        } else if (labelHits) {
          const declCols = lineHits.filter((h) => h.isDecl).map((h) => h.col + 1);
          const refCols = lineHits.filter((h) => !h.isDecl).map((h) => h.col + 1);
          const parts = [];
          if (declCols.length === 1) parts.push(`declaration col ${declCols[0]}`);
          else if (declCols.length > 1) parts.push(`${declCols.length} declarations cols ${declCols.join(", ")}`);
          if (refCols.length === 1) parts.push(`reference col ${refCols[0]}`);
          else if (refCols.length > 1) parts.push(`${refCols.length} references cols ${refCols.join(", ")}`);
          tag = ` [${parts.join("; ")}]`;
        } else {
          const cols = lineHits.map((h) => h.col + 1);
          tag = ` [${lineHits.length} hits cols ${cols.join(", ")}]`;
        }
        if (outside || !document || line >= document.lineCount) observed.incomplete = true;
        else if (document.lineAt(line).text.trim().length > 200) observed.clipped = true;
        const text = outside ? RESULTS.outsideNotShown
          : (document && line < document.lineCount ? document.lineAt(line).text.trim().slice(0, 200) || RESULTS.previewUnavailable : RESULTS.previewUnavailable);
        out.push(`${this.shown(uri.fsPath)}:${line + 1}${tag}: ${text}`);
        shownHits += lineHits.length;
      }
    }
    observed.clipped ||= count > shownHits;
    observed.incomplete ||= !!signal?.aborted;
    return { observed, output: RESULTS.references(name, count, files.size, declCount) + "\n" + out.join("\n")
      + (count > shownHits ? "\n" + RESULTS.referencesCapped(count - shownHits) : ""),
      summary: `References to ${short(name)} · ${count} in ${files.size} file${files.size === 1 ? "" : "s"}` };
  }

  /** Whole-word text matches for a name across the search roots (or an explicit root list), as path:line:text. */
  async wordMatches(/** @type {string} */ name, /** @type {AbortSignal} */ signal, caseSensitive = true, /** @type {string[] | null} */ customRoots = null) {
    const roots = customRoots ?? this.searchRoots();
    if (!roots.length) return [];
    // No lookarounds: ripgrep's own engine has none. The character either side is matched instead (or a line's end).
    const edge = nameChars(name);
    const query = `(?:^|[^${edge}])${escapeRegex(name)}(?:$|[^${edge}])`;
    const rg = this.ripgrep();
    const base = this.base();
    const opts = { ignoreCase: !caseSensitive, signal };
    /** @type {string[]} */
    const lines = [];
    for (const root of roots) {
      const found = rg
        ? await this.searchWithRipgrep(rg, root, query, true, undefined, signal, caseSensitive, opts)
        : await this.searchInJs(root, query, true, undefined, caseSensitive, opts);
      lines.push(...(root === base || !rg || /** @type {any} */ (found).shownPaths ? found : found.map((line) => {
        const m = /^(.+?):(\d+:)/.exec(line);
        return m ? this.shown(path.join(root, m[1])) + ":" + m[2] + line.slice(m[0].length) : line;
      })));
      if (lines.length > MAX_SEARCH_LINES) break;
    }
    return lines;
  }

  /** No language support answered: whole-word text matches, clearly labelled as such (saves the model a search). */
  async textMatches(/** @type {string} */ name, /** @type {AbortSignal} */ signal, /** @type {string[] | null} */ prefetched = null, /** @type {string} */ scope = "") {
    let lines = prefetched ?? await this.wordMatches(name, signal);
    if (!lines.length) return { output: RESULTS.noHitsAtAll(name, scope), summary: `${short(name)} · not found` };
    const more = lines.length > MAX_SEARCH_LINES;
    lines = lines.slice(0, MAX_SEARCH_LINES);
    return { observed: { clipped: more }, output: RESULTS.noLanguageHits(name, scope) + "\n" + lines.join("\n") + (more ? "\n\n" + RESULTS.searchCapped(MAX_SEARCH_LINES) : ""),
      summary: `${short(name)} · ${lines.length}${more ? "+" : ""} text matches` };
  }

  /**
   * No language support answered. For a definition, the files the name appears in that Solder outlines by their text
   * (PowerShell, Structured Text, batch, …): where one defines it, its body. Else whole-word text matches.
   * For an external/scratch `origin`, scopes text fallback to that file (or its scratch folder) rather than spraying
   * unrelated workspace projects, and always includes `origin.document` so target-file matches are never missed.
   * @param {string} name @param {string} find @param {AbortSignal} signal
   * @param {{file: any, document: vscode.TextDocument} | null} [origin]
   */
  async textFallback(name, find, signal, origin = null) {
    const mergeOriginLines = (/** @type {string[]} */ baseLines, /** @type {boolean} */ caseSensitive) => {
      if (!origin?.file || !origin?.document) return baseLines;
      const inDoc = wordMatchesInDocument(origin.document, origin.file.shown, name, caseSensitive);
      const originFull = path.resolve(origin.file.full).toLowerCase();
      const originShown = origin.file.shown.toLowerCase();
      const baseDir = this.base();
      // Replace every stale disk entry for the target file with its live document matches before merging siblings.
      const others = baseLines.filter((line) => {
        const m = /^(.+?):(\d+):/.exec(line);
        if (!m) return true;
        const p = m[1];
        if (p.toLowerCase() === originShown) return false;
        const resolved = path.isAbsolute(p) ? path.resolve(p) : (baseDir ? path.resolve(baseDir, p) : path.resolve(p));
        return resolved.toLowerCase() !== originFull;
      });
      return [...inDoc, ...others];
    };
    // External / scratch file: never spray unrelated workspace projects.
    if (origin?.file && !origin.file.inside) {
      const inScratch = this.inScratch(origin.file.full);
      const scratchDir = inScratch ? path.dirname(origin.file.full) : "";
      const scopeLabel = inScratch ? this.shown(scratchDir) : origin.file.shown;
      const caseless = CASELESS_KIND.has(textKind(origin.file.full));
      let lines = inScratch
        ? await this.wordMatches(name, signal, true, [scratchDir]).catch(() => [])
        : [];
      lines = mergeOriginLines(lines, true);
      if (!lines.length && caseless) {
        lines = inScratch
          ? await this.wordMatches(name, signal, false, [scratchDir]).catch(() => [])
          : [];
        lines = mergeOriginLines(lines, false);
      }
      return this.textMatches(name, signal, lines, scopeLabel);
    }
    const exact = mergeOriginLines(await this.wordMatches(name, signal, true).catch(() => []), true);
    let lines = exact;
    const tried = new Set();
    const tryDefs = async (/** @type {string[]} */ list) => {
      const files = [...new Set(list.map((line) => /^(.+?):\d+:/.exec(line)?.[1] ?? "").filter((p) => p && textKind(p) && !tried.has(p.toLowerCase())))].slice(0, TEXT_LOOKUP_FILES);
      /** @type {{full: string, document: vscode.TextDocument}[]} */
      const places = [];
      for (const shown of files) {
        tried.add(shown.toLowerCase());
        try {
          const file = this.resolve(shown);
          if (!this.mayRead(file.full)) continue;
          places.push({ full: file.full, document: await vscode.workspace.openTextDocument(file.uri) });
        } catch { /* gone, or not text: left out */ }
      }
      return places.length ? this.textDefinitions(name, places) : null;
    };
    if (find === "definition") {
      const own = await tryDefs(exact);
      if (own) return own;
    }
    // Case-insensitive languages (PowerShell, ST/SCL, TwinCAT, SQL, batch): retry case-insensitively when exact missed.
    if (!exact.length || exact.some((line) => CASELESS_KIND.has(textKind(/^(.+?):\d+:/.exec(line)?.[1] ?? "")))) {
      let looseLines = (await this.wordMatches(name, signal, false).catch(() => []))
        .filter((line) => CASELESS_KIND.has(textKind(/^(.+?):\d+:/.exec(line)?.[1] ?? "")));
      if (origin?.file && CASELESS_KIND.has(textKind(origin.file.full))) {
        looseLines = mergeOriginLines(looseLines, false);
      }
      if (find === "definition" && looseLines.length) {
        const own = await tryDefs(looseLines);
        if (own) return own;
      }
      if (looseLines.length) {
        if (!lines.length) lines = looseLines;
        else {
          const seen = new Set(lines);
          lines = [...lines, ...looseLines.filter((line) => !seen.has(line))];
        }
      }
    }
    return this.textMatches(name, signal, lines, "");
  }

  /**
   * Where Solder's outline of these files' text defines `name`, with its body (to its end, or to the next definition
   * when its end can't be told), as definitions() shows a language server's; null when none does.
   * @param {string} name @param {{full: string, document: vscode.TextDocument}[]} places
   */
  textDefinitions(name, places) {
    /** @type {{full: string, document: vscode.TextDocument, first: number, last: number}[]} */
    const found = [];
    for (const { full, document } of places) {
      const entries = textOutline(document.getText(), full);
      if (!entries) continue;
      for (const { entry, last } of definedIn(entries, name, full, document.lineCount)) found.push({ full, document, first: entry.start - 1, last: Math.min(last, document.lineCount) - 1 });
    }
    if (!found.length) return null;
    const blocks = [];
    const observed = { clipped: found.length > MAX_DEFINITIONS, incomplete: false };
    for (const { full, document, first, last } of found.slice(0, MAX_DEFINITIONS)) {
      const end = Math.min(last, first + MAX_DEFINITION_LINES - 1);
      const lines = [];
      let size = 0;
      let cut = end < last;
      for (let line = first; line <= end; line++) {
        const text = `${line + 1}\t${document.lineAt(line).text}`;
        if (size + text.length > MAX_DEFINITION_CHARS) { lines.push(text.slice(0, Math.max(200, MAX_DEFINITION_CHARS - size))); cut = true; break; }
        lines.push(text);
        size += text.length + 1;
      }
      observed.clipped ||= cut;
      blocks.push(`${this.shown(full)} ${first + 1}–${last + 1}:\n${lines.join("\n")}` + (cut ? "\n" + RESULTS.definitionCut : ""));
    }
    return { observed, output: RESULTS.textDefinitions(name, found.length) + "\n\n" + blocks.join("\n\n"),
      summary: `Definition of ${short(name)} · ${found.length === 1 ? this.shown(found[0].full) : found.length + " places"} (by text)` };
  }

  // -------------------------------------------------------------------- changes --

  /** What's changed in git since the last commit: the files, or one file's or folder's diff. */
  async changes(/** @type {any} */ args, /** @type {AbortSignal} */ signal) {
    if (!this.root()) throw new ToolError(RESULTS.noWorkspace);
    const target = args.path ? this.resolve(args.path) : null;
    let folders = this.gitFolders();
    if (target) {
      let stat;
      try { stat = fs.statSync(target.full); } catch { stat = null; }
      let folder = stat?.isDirectory() ? target.full : path.dirname(target.full);
      // A path that's gone (a removed folder): git runs from the nearest folder that's still there.
      while (!fs.existsSync(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder);
      folders = [folder];
    }
    const git = this.gitPath();
    const matches = [];
    for (const folder of folders) {
      try {
        // Resolve rev-parse --show-toplevel fresh per `changes` call so newly initialized nested repos are seen immediately.
        const top = (await runGit(git, folder, ["rev-parse", "--show-toplevel"], signal)).trim();
        matches.push({ folder, top });
      } catch (error) {
        const e = /** @type {any} */ (error);
        if (e.code === "ENOENT" || e.code === "EACCES" || e.code === "EPERM") {
          (this._root || this)._gitPathCache = { value: "", at: 0 };
          throw new ToolError(RESULTS.noGit);
        }
        if (!/not a git repository/i.test(e.message)) throw new ToolError(RESULTS.gitFailed(e.message));
      }
    }
    if (!matches.length) throw new ToolError(RESULTS.notGit(target ? target.shown : folders.join(", ") || this.folder));
    if (matches.length > 1) throw new ToolError(RESULTS.chooseGit(matches.map(m => m.folder)));
    const { folder, top } = matches[0];
    const where = target ? target.shown : folders.length > 1 ? folder : (this.location?.folder ?? this.folder);
    const result = await this.gitChanges(args, signal, git, top, target, target ? target.full : folder, where);
    if (folders.length > 1) {
      result.output = RESULTS.gitFolder(folder) + "\n" + result.output;
      result.summary += " · " + folder;
    }
    return result;
  }

  /** @param {any} args @param {AbortSignal} signal @param {string} git @param {string} top
   * @param {any} target @param {string} scope @param {string} where */
  async gitChanges(args, signal, git, top, target, scope, where) {
    const realTop = realPath(top);
    const spec = path.relative(realTop, realPath(scope)).split(path.sep).join("/");
    // Literal, so a folder like app/[slug] isn't read as a pattern.
    const pathspec = ["--", spec && spec !== "." ? ":(literal)" + spec : "."];
    const observed = { path: where, clipped: false, incomplete: false };
    const [quiet, hasHead] = await Promise.all([
      quietFilters(git, top, signal),
      runGit(git, top, ["rev-parse", "--verify", "--quiet", "HEAD"], signal).then(() => true, () => false),
    ]);
    const fail = (/** @type {any} */ error) => { throw new ToolError(RESULTS.gitFailed(error.message)); };
    const fullOf = (/** @type {string} */ file) => path.join(top, ...file.split("/"));

    // Helper: validate a user/model-provided git ref (rejects flags and non-existent commits).
    const resolveRef = async (/** @type {string} */ raw) => {
      const ref = String(raw ?? "").trim();
      if (!validGitRef(ref)) throw new ToolError(RESULTS.badRef(ref || "(empty)"));
      const ok = await runGit(git, top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], signal).then(() => true, () => false);
      if (!ok) throw new ToolError(RESULTS.badRef(ref));
      return ref;
    };

    // Helper: cap a diff cleanly and list any remaining files omitted past MAX_DIFF_CHARS.
    const capDiff = (/** @type {string} */ diff) => {
      if (diff.length <= MAX_DIFF_CHARS) return diff;
      observed.clipped = true;
      const shownPart = diff.slice(0, MAX_DIFF_CHARS);
      const shownHeaders = new Set([...shownPart.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map((m) => m[1]));
      const moreFiles = [...new Set([...diff.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map((m) => m[1]).filter((f) => !shownHeaders.has(f)))]
        .map((f) => this.shown(fullOf(f)));
      const restNote = moreFiles.length ? `\nRemaining files in diff: ${moreFiles.slice(0, 30).join(", ")}${moreFiles.length > 30 ? `, … (+${moreFiles.length - 30})` : ""}` : "";
      return shownPart + "\n" + TEXTS.resultCut(diff.length - MAX_DIFF_CHARS) + restNote;
    };

    // Mode 1: git blame on a single file (or line range, capped at MAX_BLAME_LINES).
    if (args.blame) {
      if (!target) throw new ToolError(RESULTS.blameNeedsPath);
      await this.mustBeFile(target);
      if (!hasHead) return { observed, output: RESULTS.noCommits, summary: `Blame ${target.shown} · no commits` };
      const start = Math.max(1, Math.trunc(Number(args.start_line) || 1));
      const requestedEnd = Number(args.end_line) ? Math.max(start, Math.trunc(Number(args.end_line))) : start + MAX_BLAME_LINES - 1;
      const capped = requestedEnd - start + 1 > MAX_BLAME_LINES;
      const end = capped ? start + MAX_BLAME_LINES - 1 : requestedEnd;
      const rel = path.relative(realTop, realPath(target.full)).split(path.sep).join("/");
      const raw = await runGit(git, top, ["blame", "--porcelain", `-L${start},${end}`, "--", rel], signal, quiet).catch(fail);
      let out = formatBlame(raw);
      const count = out ? out.split("\n").length : 0;
      observed.clipped = out.length > MAX_DIFF_CHARS || capped || (!args.end_line && count >= MAX_BLAME_LINES);
      if (out.length > MAX_DIFF_CHARS) out = out.slice(0, MAX_DIFF_CHARS) + "\n" + TEXTS.resultCut(out.length - MAX_DIFF_CHARS);
      if (capped || (!args.end_line && count >= MAX_BLAME_LINES)) out += "\n\n" + RESULTS.blameCapped(MAX_BLAME_LINES);
      return { observed, output: out || RESULTS.noChanges(where), summary: `Blame ${target.shown} · lines ${start}–${start + Math.max(0, count - 1)}` };
    }

    // Mode 2: git log (last N commits, optionally scoped to path and/or since base).
    if (args.log !== undefined && args.log !== null) {
      const count = Math.min(MAX_LOG_COMMITS, Math.max(1, Math.trunc(Number(args.log) || 10)));
      if (!hasHead) return { observed, output: RESULTS.noCommits, summary: "Git log · no commits" };
      const base = args.base ? await resolveRef(args.base) : "";
      const rev = base ? `${base}..HEAD` : "HEAD";
      const logArgs = ["log", `-n${count}`, "--date=short", "--format=%h %ad %an — %s", ...(count <= 10 ? ["--stat"] : []), rev, ...pathspec];
      let out = (await runGit(git, top, logArgs, signal, quiet).catch(fail)).trim();
      if (!out) return { observed, output: RESULTS.noLog(where, base), summary: "Git log · none" };
      if (out.length > MAX_DIFF_CHARS) out = out.slice(0, MAX_DIFF_CHARS) + "\n" + TEXTS.resultCut(out.length - MAX_DIFF_CHARS);
      observed.clipped = out.length > MAX_DIFF_CHARS || Number(args.log) > MAX_LOG_COMMITS;
      const shownCommits = out.split("\n").filter((line) => /^[0-9a-f]{6,} \d{4}-\d{2}-\d{2} /.test(line)).length || count;
      return { observed, output: out, summary: `Git log · ${shownCommits} commit${shownCommits === 1 ? "" : "s"}${where ? ` · ${where}` : ""}${base ? ` since ${base}` : ""}` };
    }

    // Mode 3: diff against a base ref (e.g. main for PR self-review), from merge-base to working tree.
    if (args.base) {
      const base = await resolveRef(args.base);
      const compare = hasHead
        ? (await runGit(git, top, ["merge-base", base, "HEAD"], signal).then((s) => s.trim(), () => base)) || base
        : base;
      const unsaved = vscode.workspace.textDocuments
        .filter((doc) => doc.isDirty && doc.uri.scheme === "file" && within(doc.uri.fsPath, scope)).map((doc) => this.shown(doc.uri.fsPath));
      observed.incomplete = unsaved.length > 0;
      const tail = unsaved.length ? "\n\n" + RESULTS.unsaved(unsaved) : "";
      const [numstat, rawDiff, commitsRaw, statusRaw] = await Promise.all([
        runGit(git, top, ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "-z", compare, ...pathspec], signal, quiet).catch(fail),
        runGit(git, top, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", compare, ...pathspec], signal, quiet).catch(fail),
        hasHead ? runGit(git, top, ["log", "--oneline", "-n20", `${compare}..HEAD`, ...pathspec], signal, quiet).catch(() => { observed.incomplete = true; return ""; }) : Promise.resolve(""),
        runGit(git, top, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...pathspec], signal, quiet).catch(() => { observed.incomplete = true; return ""; }),
      ]);
      const diff = withoutSignatureLines(rawDiff);
      const fresh = parseStatus(statusRaw).filter((e) => e.state === "new").map((e) => this.shown(fullOf(e.path)));
      const statPairs = parseNumstat(numstat);
      if (!statPairs.length && !fresh.length) {
        return { observed, output: RESULTS.noBaseChanges(base, where) + tail, summary: `Changes vs ${base} · none` };
      }
      if (!target) {
        const lines = statPairs.slice(0, MAX_CHANGED).map(([file, count]) => `${this.shown(fullOf(file))} · ${count}`);
        for (const f of fresh) if (lines.length < MAX_CHANGED) lines.push(`${f} · new`);
        const total = statPairs.length + fresh.length;
        observed.clipped = total > MAX_CHANGED || diff.length > INLINE_DIFF_CHARS || commitsRaw.trim().split("\n").length >= 20;
        const commits = commitsRaw.trim() ? `\n\nCommits since ${base}:\n${commitsRaw.trim()}` : "";
        const inline = diff.trim() && diff.length <= INLINE_DIFF_CHARS ? "\n\n" + diff.trim() : "";
        return { observed,
          output: RESULTS.baseChanges(base, total, !!inline) + "\n" + lines.join("\n")
            + (total > MAX_CHANGED ? "\n" + RESULTS.changedCapped(total - MAX_CHANGED) : "") + commits + inline + tail,
          summary: `Changes vs ${base} · ${total} file${total === 1 ? "" : "s"}`,
        };
      }
      const parts = [capDiff(diff).trim(), fresh.length ? RESULTS.newFiles(fresh) : ""].filter(Boolean);
      return { observed, output: (parts.join("\n\n") || RESULTS.noBaseChanges(base, where)) + tail,
        summary: `Changes in ${target.shown} vs ${base}` };
    }

    const entries = parseStatus(await runGit(git, top, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...pathspec], signal, quiet).catch(fail));
    const unsaved = vscode.workspace.textDocuments
      .filter((doc) => doc.isDirty && doc.uri.scheme === "file" && within(doc.uri.fsPath, scope)).map((doc) => this.shown(doc.uri.fsPath));
    observed.incomplete = unsaved.length > 0;
    const tail = (unsaved.length ? "\n\n" + RESULTS.unsaved(unsaved) : "") + (hasHead ? "" : "\n\n" + RESULTS.noCommits);
    if (!entries.length) return { observed, output: RESULTS.noChanges(where) + tail, summary: "Changes · none" };
    const fresh = entries.filter((entry) => entry.state === "new").map((entry) => this.shown(fullOf(entry.path)));
    const hasTracked = entries.some((entry) => entry.state !== "new");
    if (!target) {
      /** @type {Map<string, string>} */
      const counts = new Map();
      let diff = "";
      if (hasHead && hasTracked) {
        const [numstat, rawDiff] = await Promise.all([
          runGit(git, top, ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "-z", "HEAD", ...pathspec], signal, quiet).catch(() => { observed.incomplete = true; return ""; }),
          runGit(git, top, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "HEAD", ...pathspec], signal, quiet).catch(() => { observed.incomplete = true; return ""; }),
        ]);
        for (const [file, count] of parseNumstat(numstat)) counts.set(file, count);
        diff = withoutSignatureLines(rawDiff);
      }
      const lines = entries.slice(0, MAX_CHANGED).map((entry) =>
        `${this.shown(fullOf(entry.path))} · ${entry.label}${counts.has(entry.path) ? " · " + counts.get(entry.path) : ""}`);
      const inline = diff.trim() && diff.length <= INLINE_DIFF_CHARS ? "\n\n" + diff.trim() : "";
      observed.clipped = entries.length > MAX_CHANGED || diff.length > INLINE_DIFF_CHARS;
      return { observed, output: RESULTS.changedFiles(entries.length, !!inline) + "\n" + lines.join("\n")
        + (entries.length > MAX_CHANGED ? "\n" + RESULTS.changedCapped(entries.length - MAX_CHANGED) : "") + inline + tail,
        summary: `Changes · ${entries.length} file${entries.length === 1 ? "" : "s"}` };
    }
    const diff = capDiff(hasHead && hasTracked ? withoutSignatureLines(await runGit(git, top, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "HEAD", ...pathspec], signal, quiet).catch(fail)) : "");
    const parts = [diff.trim(), fresh.length ? RESULTS.newFiles(fresh) : ""].filter(Boolean);
    return { observed, output: (parts.join("\n\n") || RESULTS.noChanges(where)) + tail,
      summary: `Changes in ${target.shown} · ${entries.length} file${entries.length === 1 ? "" : "s"}` };
  }

  /** The git VS Code itself uses (its git extension found it, as a whole path), or git on the trusted search path (cached 60 s). */
  gitPath() {
    try {
      const api = vscode.extensions.getExtension("vscode.git")?.exports?.getAPI?.(1);
      const git = String(api?.git?.path || "");
      if (git && path.isAbsolute(git)) return git;
    } catch { /* not active yet, or turned off */ }
    const cache = (this._root || this)._gitPathCache;
    const now = Date.now();
    if (cache?.value && now - cache.at < 60_000) return cache.value;
    // A bare name would let Windows start a git.exe in the folder git runs in: found as a command's program is instead.
    const found = trustedProgram("git", [...this.roots(), ...(this.scratchDir ? [this.scratchDir] : [])]);
    if (found) (this._root || this)._gitPathCache = { value: found, at: now };
    return found;
  }

  /**
   * Diff for generating a commit message: staged changes first, else working-tree changes against HEAD
   * (plus untracked file names). Strips Authenticode signature lines and caps output to keep requests small.
   * @param {string} repoRoot @param {AbortSignal} signal @returns {Promise<{staged: boolean, diff: string}>}
   */
  async commitDiff(repoRoot, signal) {
    const git = this.gitPath();
    const quiet = await quietFilters(git, repoRoot, signal);
    const hasHead = await runGit(git, repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], signal).then(() => true, () => false);
    const MAX_COMMIT_DIFF = 16_000;
    const cap = (/** @type {string} */ stat, /** @type {string} */ body) => {
      const clean = withoutSignatureLines(body).trim();
      if (!clean) return stat.trim();
      if (clean.length <= MAX_COMMIT_DIFF) return clean;
      const head = stat.trim() ? stat.trim() + "\n\n" : "";
      const room = Math.max(2_000, MAX_COMMIT_DIFF - head.length);
      return head + clean.slice(0, room) + `\n…(${(clean.length - room).toLocaleString("en-US")} characters omitted)…`;
    };
    const [stagedStat, stagedRaw] = await Promise.all([
      runGit(git, repoRoot, ["diff", "--cached", "--stat", "--no-ext-diff", "--no-textconv", "--no-color"], signal, quiet).catch(() => ""),
      runGit(git, repoRoot, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "-U2"], signal, quiet).catch(() => ""),
    ]);
    if (stagedRaw.trim() || stagedStat.trim()) return { staged: true, diff: cap(stagedStat, stagedRaw) };
    const statusRaw = await runGit(git, repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], signal, quiet).catch(() => "");
    const entries = parseStatus(statusRaw);
    if (!entries.length) return { staged: false, diff: "" };
    const untracked = entries.filter((e) => e.state === "new").map((e) => e.path);
    let wtStat = "";
    let wtRaw = "";
    if (hasHead) {
      [wtStat, wtRaw] = await Promise.all([
        runGit(git, repoRoot, ["diff", "--stat", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD"], signal, quiet).catch(() => ""),
        runGit(git, repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U2", "HEAD"], signal, quiet).catch(() => ""),
      ]);
    }
    const extra = untracked.length ? `New untracked files:\n${untracked.slice(0, 40).map((f) => `- ${f}`).join("\n")}` + (untracked.length > 40 ? `\n- …and ${untracked.length - 40} more` : "") : "";
    const combined = [cap(wtStat, wtRaw), extra].filter(Boolean).join("\n\n");
    return { staged: false, diff: combined };
  }

  /** @param {any} args @param {string[]} [sameName] @param {AbortSignal} [signal] @param {any} [resolved] @param {import("vscode").FileStat} [knownStat] */
  async outline(args, sameName, signal, resolved = undefined, knownStat = undefined) {
    const file = resolved || this.resolve(args.path);
    await this.mustBeFile(file, sameName, knownStat, signal);
    let document;
    try {
      document = await vscode.workspace.openTextDocument(file.uri); // opening it wakes its language support
    } catch {
      throw new ToolError(RESULTS.notText(file.shown));
    }
    const symbols = await this.symbolsOf(document, signal);
    const entries = outlineEntries(symbols, (kind) => vscode.SymbolKind[kind] ?? "Symbol");
    if (!entries.length) {
      // No language support for it: Solder's own outline of its text (PowerShell, Structured Text, batch, …), so a big
      // file still needn't be read whole.
      const own = textOutline(document.getText(), file.full);
      const lines = own ? outlineLines(own) : [];
      if (!lines.length) return { output: RESULTS.noOutline(file.shown, document.lineCount), summary: `Outline of ${file.shown} · none` };
      const first = lines.slice(0, MAX_OUTLINE);
      return { observed: { path: file.shown, clipped: first.length < lines.length }, output: RESULTS.textOutlineHead(file.shown, document.lineCount) + "\n" + first.join("\n")
        + (lines.length > first.length ? "\n" + RESULTS.outlineCapped(lines.length - first.length) : ""),
        summary: `Outline of ${file.shown} · ${lines.length} entr${lines.length === 1 ? "y" : "ies"} (by text)` };
    }
    const shown = entries.slice(0, MAX_OUTLINE);
    const more = entries.length - shown.length;
    return { observed: { path: file.shown, clipped: more > 0 }, output: RESULTS.outlineHead(file.shown, document.lineCount) + "\n" + shown.join("\n")
      + (more > 0 ? "\n" + RESULTS.outlineCapped(more) : ""),
      summary: `Outline of ${file.shown} · ${entries.length} entr${entries.length === 1 ? "y" : "ies"}` };
  }

  /**
   * The document's symbols from VS Code's providers, giving a cold language server a few seconds. A language that
   * gave nothing after the whole wait, for a file Solder outlines by its text or a long one, isn't waited for again in
   * this window (asked once each time still, so one that starts late is used when it does).
   */
  async symbolsOf(/** @type {vscode.TextDocument} */ document, /** @type {AbortSignal | undefined} */ signal = undefined) {
    const ready = this._outlined.has(document.languageId) || this._silent.has(document.languageId) || document.languageId === "plaintext";
    const until = Date.now() + (ready ? 4_000 : 8_000);
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return [];
      const left = until - Date.now();
      if (left <= 0) return [];
      const result = await deadline(vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", document.uri), left, signal);
      if (signal?.aborted) return [];
      if (Array.isArray(result) && result.length) {
        this._outlined.add(document.languageId);
        this._silent.delete(document.languageId);
        return result;
      }
      if (!ready && attempt >= OUTLINE_WAITS_MS.length && (textKind(document.uri.fsPath ?? "") || document.lineCount >= SILENT_LINES)) {
        this._silent.add(document.languageId);
      }
      if (ready || attempt >= OUTLINE_WAITS_MS.length) return [];
      const wait = Math.min(OUTLINE_WAITS_MS[attempt], Math.max(0, until - Date.now()));
      if (wait <= 0) return [];
      await new Promise((resolve) => {
        const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(undefined); };
        const t = setTimeout(done, wait);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
  }

  // --------------------------------------------------------------------- search --

  async search(/** @type {any} */ args, /** @type {AbortSignal} */ signal) {
    if (args.docs) return this.searchDocs(String(args.query), signal);
    const query = String(args.query);
    const filesOnly = !!args.files_only;
    /**
     * Where to look: the folder ripgrep runs in, and what it searches there ("." for all of it). With a path, that
     * file or folder only (an attached file or a paste is outside the workspace), resolved as read_file resolves it.
     * @type {{root: string, target: string}[]}
     */
    let places;
    let where = "";
    /** @type {ReturnType<WorkspaceTools["resolve"]> | null} */
    let scope = null;
    if (args.path) {
      scope = this.resolve(args.path);
      let stat;
      try { stat = fs.statSync(scope.full); } catch { throw new ToolError(RESULTS.missing(scope.shown), await this.nearby(scope)); }
      if (!stat.isDirectory() && isOffice(scope.full)) return this.searchOffice(scope, query, !!args.regex, filesOnly, signal);
      places = [stat.isDirectory() ? { root: scope.full, target: "." } : { root: path.dirname(scope.full), target: path.basename(scope.full) }];
      where = scope.shown;
    } else {
      places = this.searchRoots().map((root) => ({ root, target: "." }));
      if (!places.length) throw new ToolError(RESULTS.noWorkspace);
    }
    const rg = this.ripgrep();
    const base = this.base();
    const limit = filesOnly ? MAX_FOUND : MAX_SEARCH_LINES;
    // If args.path is a folder and args.glob repeats that folder prefix (e.g. path: "src", glob: "src/**/*.js"), strip it.
    let glob = args.glob ? String(args.glob) : undefined;
    if (glob && where && places.length === 1 && places[0].target === ".") {
      const normWhere = where.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      const normGlob = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (normWhere && !fs.existsSync(path.join(places[0].root, normWhere))) {
        if (normGlob.replace(/\/+$/, "").toLowerCase() === normWhere.toLowerCase()) glob = undefined;
        else if (normGlob.toLowerCase().startsWith(normWhere.toLowerCase() + "/")) glob = normGlob.slice(normWhere.length + 1);
      }
    }
    /** @type {string[]} */
    let lines = [];
    /** @type {string[]} */
    const busyFiles = [];
    let incomplete = false;
    let capped = false;
    for (const { root, target } of places) {
      const options = { target, count: filesOnly, signal, shownAs: scope?.builtin ? scope.shown : "" };
      const found = rg ? await this.searchWithRipgrep(rg, root, query, !!args.regex, glob, signal, false, options)
        : await this.searchInJs(root, query, !!args.regex, glob, false, options);
      if (/** @type {any} */ (found).incomplete) incomplete = true;
      if (/** @type {any} */ (found).capped) capped = true;
      const remap = (!!scope?.builtin && !!rg) || !(root === base || !rg || /** @type {any} */ (found).shownPaths);
      for (const file of /** @type {string[]} */ (/** @type {any} */ (found).busyFiles || [])) {
        busyFiles.push(scope?.builtin ? scope.shown : remap ? this.shown(path.join(root, file)) : file);
      }
      // ripgrep's paths are relative to where it ran: as the model sees paths, for the other folders.
      lines.push(...(!remap ? found : found.map((line) => {
        const cut = line.indexOf(":");
        if (cut <= 0) return line;
        const label = scope?.builtin ? scope.shown : this.shown(path.join(root, line.slice(0, cut)));
        return label + line.slice(cut);
      })));
      if (lines.length > limit) break;
    }
    const count = lines.length;
    const observed = { path: scope?.shown || "", glob, clipped: count > limit || capped || busyFiles.length > 0, incomplete };
    if (!count) {
      return { observed, output: RESULTS.noMatches(query, [where, args.glob].filter(Boolean).join(", ")), summary: `Searched "${short(query)}" · no matches` };
    }
    const singleFile = places.length === 1 && places[0].target !== ".";
    let note = incomplete ? "\n\n" + RESULTS.searchIncomplete(SEARCH_MS / 1000) : "";
    const isMultilineQuery = (!args.regex && query.includes("\n")) || (!!args.regex && patternIsMultiline(query));
    const busyUnit = isMultilineQuery ? "matching lines" : "matches";
    const busyNote = busyFiles.length && !filesOnly
      ? `\n\n(${MAX_PER_FILE}+ ${busyUnit} in: ${busyFiles.slice(0, 10).join(", ")}${busyFiles.length > 10 ? `, … (+${busyFiles.length - 10})` : ""})`
      : "";
    if (filesOnly) {
      // Each file once, with how many of its lines match: path (N).
      const files = lines.map((line) => { const cut = line.lastIndexOf(":"); return `${line.slice(0, cut)} (${line.slice(cut + 1)})`; })
        .sort((a, b) => a.localeCompare(b));
      const over = count > MAX_FOUND || capped;
      return { observed, output: files.slice(0, MAX_FOUND).join("\n") + (over ? "\n\n" + RESULTS.filesCapped(MAX_FOUND) : "") + note,
        summary: `Searched "${short(query)}" · ${over ? MAX_FOUND + "+" : count} file${count === 1 ? "" : "s"}` };
    }
    // With the lines around each match: read from the files as the editor has them (unsaved changes included).
    const around = Math.min(5, Math.max(0, Math.round(Number(args.context_lines) || 0)));
    if (around) {
      const { output: shown, unshown, left } = formatWithContext(lines, (file) => {
        try {
          const full = this.resolve(file).full;
          const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath.toLowerCase() === full.toLowerCase());
          const text = open ? open.getText() : decodeText(fs.readFileSync(full));
          return text === null ? null : text.split(/\r\n|\r|\n/);
        } catch { return null; }
      }, around, MAX_SEARCH_LINES);
      const moreFiles = !singleFile ? formatUnshownFiles(unshown) : "";
      const over = count > MAX_SEARCH_LINES || capped;
      const cap = left ? "" : capped ? "\n\n" + RESULTS.searchCapped(MAX_SEARCH_LINES) : "";
      return { observed: { ...observed, clipped: observed.clipped || !!left }, output: shown + (moreFiles ? "\n" + moreFiles : "") + busyNote + cap + note,
        summary: `Searched "${short(query)}" · ${over ? MAX_SEARCH_LINES + "+" : count} matches, with the lines around them` };
    }
    if (count > MAX_SEARCH_LINES || capped) {
      const overflow = lines.slice(MAX_SEARCH_LINES);
      lines = lines.slice(0, MAX_SEARCH_LINES);
      const moreFiles = !singleFile ? formatUnshownFiles(countByFile(overflow)) : "";
      note = busyNote + (moreFiles ? "\n\n" + moreFiles : "") + "\n\n" + RESULTS.searchCapped(MAX_SEARCH_LINES) + note;
    } else {
      note = busyNote + note;
    }
    return { observed, output: lines.join("\n") + note, summary: `Searched "${short(query)}" · ${count > MAX_SEARCH_LINES || capped ? MAX_SEARCH_LINES + "+" : count} lines` };
  }

  // ----------------------------------------------------------------------- docs --

  /** Configured docs folders from settings without synchronous disk/UNC probes: [{path, about}]. */
  configuredDocsFolders() {
    const raw = solderSettings().get("docsFolders", []);
    /** @type {{path: string, about: string}[]} */
    const out = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      const given = typeof item === "string" ? item : item && typeof item === "object" ? String(item.path ?? "") : "";
      const about = item && typeof item === "object" ? String(item.about ?? "").trim() : "";
      if (!given.trim()) continue;
      const full = path.resolve(given.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
      if (!out.some((folder) => folder.path.toLowerCase() === full.toLowerCase())) out.push({ path: full, about });
    }
    return out;
  }

  /** Asynchronously probe configured docs folders without stalling the extension host on slow UNC shares. */
  _probeDocsFolders(/** @type {{path: string, about: string}[]} */ list) {
    if (this._docsLifetime.signal.aborted) return;
    const cache = (this._docsReachable ??= new Map());
    const inflight = (this._docsProbing ??= new Set());
    const now = Date.now();
    for (const folder of list) {
      const key = folder.path.toLowerCase();
      const prev = cache.get(key);
      if (inflight.has(key) || (prev && now - prev.at < 30_000)) continue;
      inflight.add(key);
      fs.promises.stat(folder.path)
        .then((st) => cache.set(key, { ok: st.isDirectory(), at: Date.now() }))
        .catch(() => cache.set(key, { ok: false, at: Date.now() }))
        .finally(() => inflight.delete(key));
    }
  }

  /**
   * Configured docs folders: never runs synchronous statSync on UNC/network shares and never drops indexed roots
   * during transient network blips. Background async probes track reachability.
   */
  docsFolders() {
    const list = this.configuredDocsFolders();
    this._probeDocsFolders(list);
    return list;
  }

  /** The docs index's state, for the settings screen. */
  docsState() {
    const list = this.docsFolders();
    const folders = list.length;
    // The daily budget also covers memory in a profile with no docs index.
    const budget = this.embedBudget(), limit = this.embedBudgetSetting();
    const locked = policy.locked("embedDailyBudget");
    const raised = locked ? undefined : budget.raisedToday();
    const embedUsage = { free: this.embedFree() && !locked, today: budget.used(), budget: raised ?? limit, raised: raised !== undefined };
    const index = folders ? this.docsIndex() : null;
    if (!index) return { available: folders === 0, folders, indexed: 0, active: false, embedUsage };
    index.setRoots(list.map((f) => f.path));
    let indexed = 0;
    try { indexed = index.active ? Math.max(index.progress.indexed, index.count()) : index.count(); } catch { indexed = 0; }
    const model = this.semantic();
    let meaning = null;
    if (model) {
      try {
        meaning = { model, ...index.vectorCount(model), tokens: index.embedding.tokens, error: index.embedding.error, waiting: index.embedding.waiting ?? null,
          held: this.embedState().held, pacing: !!index.embedding.pacing,
          paused: !!index.embedding.paused, free: this.embedFree(), shared: this.embedCache()?.folder || "", reused: index.embedding.reused, given: index.embedding.given,
          sharedProblem: index.embedding.sharedProblem };
      } catch { meaning = null; }
    }
    return { available: true, folders, indexed, active: !!index.active, meaning, embedUsage };
  }

  /** Release the docs index SQLite connection and background resources on extension deactivation. */
  dispose() {
    if (this._docsLifetime.signal.aborted) return;
    const index = this._docs;
    this._docs = null; // Late callbacks and chat views must never reopen it.
    clearTimeout(this._docsTimer);
    this._docsLifetime.abort();
    this._docsRun?.controller.abort();
    this._docsRun = null;
    if (!index) return;
    // Abort is cooperative. A refresh or vector search may still be using SQLite.
    const draining = [...this._docsReaders];
    if (index.active) draining.push(index.active);
    if (draining.length) void Promise.allSettled(draining).then(() => index.close());
    else index.close();
  }

  /** The docs index (opened on first use), or null when this VS Code's runtime has no SQLite. */
  docsIndex() {
    if (this._docs === undefined) {
      this._docs = docsAvailable() ? new DocsIndex(path.join(this.context.globalStorageUri.fsPath, "docs", "docs.sqlite")) : null;
    }
    return this._docs;
  }

  /** Today's embedding count and budget (a small file beside the index). */
  embedBudget() {
    this._budget ??= new EmbedBudget(path.join(this.context.globalStorageUri.fsPath, "docs", "embed-budget.json"));
    return this._budget;
  }

  /**
   * The shared embeddings folder (the embeddingsCache setting, or your organization's), or null when there's none: a
   * full path, a network share as a rule. Vectors only are read from it and written to it.
   */
  embedCache() {
    const given = String(solderSettings().get("embeddingsCache", "") || "").trim().replace(/^~(?=$|[\\/])/, os.homedir());
    if (!given || !path.isAbsolute(given)) return null;
    const folder = path.resolve(given);
    if (this._embedCache?.folder !== folder) this._embedCache = new EmbedCache(folder);
    return this._embedCache;
  }

  /** The daily embedding budget's setting (your organization's, if it sets one), in tokens. */
  embedBudgetSetting() {
    const value = Number(solderSettings().get("embedDailyBudget", 250_000));
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 250_000;
  }

  /** The embedding rate's setting (your organization's, if it sets one): tokens a minute, 0 for no limit. */
  embedRateSetting() {
    const value = Number(solderSettings().get("embedTokensPerMinute", 250_000));
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 250_000;
  }

  /** A gateway on this PC (a local embeddings server) is free: neither counted nor held to the budget. */
  embedFree() {
    try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(String(solderSettings().get("endpoint", ""))).hostname); } catch { return false; }
  }

  /** Raise today's budget by another day's worth, until midnight UTC (Settings → Docs / RAG), and carry on embedding. */
  raiseEmbedBudget() {
    const budget = this.embedBudget();
    budget.raiseToday(budget.allowed(this.embedBudgetSetting()) + Math.max(this.embedBudgetSetting(), 50_000));
    if (this.semantic() && this.docsFolders().length) this.refreshDocs();
  }

  /**
   * Bring the docs index up to date in the background (on start, and when the folders change). Big
   * folders take a while the first time; searches meanwhile say the index is still being built.
   */
  async refreshDocs() {
    if (this._docsLifetime.signal.aborted) return;
    const folders = this.docsFolders().map((folder) => folder.path);
    const dbFile = path.join(this.context.globalStorageUri.fsPath, "docs", "docs.sqlite");
    // Avoid creating/opening docs.sqlite on startup when no docs folders are configured and no index exists yet.
    if (!folders.length && this._docs === undefined && !fs.existsSync(dbFile)) return;
    const index = this.docsIndex();
    if (!index) return;
    const model = this.semantic();
    // What this run is for. A run started for something else (a folder since removed, search by meaning since turned
    // off, another model, gateway or shared folder) is stopped at once: it sends nothing more of what was withdrawn.
    const held = this.embedState().held;
    const mark = JSON.stringify([folders, model, this.embedCache()?.folder || "", String(solderSettings().get("endpoint", "") || ""), held, this.embedState().agreed]);
    if (index.active) {
      if (this._docsRun && this._docsRun.mark !== mark) this._docsRun.controller.abort();
      // Again after it, once however often that's asked meanwhile.
      if (!this._docsAgain) {
        this._docsAgain = true;
        index.active.catch(() => {}).finally(() => {
          this._docsAgain = false;
          if (!this._docsLifetime.signal.aborted) this.refreshDocs();
        });
      }
      return;
    }
    const controller = new AbortController();
    this._docsRun = { mark, controller };
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: model ? "Solder: indexing docs, with meaning" : "Solder: indexing docs" },
      (progress) => {
        if (controller.signal.aborted || this._docsLifetime.signal.aborted) return Promise.resolve();
        // The status bar counts the passages as they get their vectors; the log has a line every 320 or so.
        let logged = 0;
        const embed = model && this.embedder && !held ? { model, cache: this.embedCache(),
          fn: (/** @type {string[]} */ texts, /** @type {AbortSignal | undefined} */ signal) => this.embedder(model, texts, signal),
          confirm: (/** @type {number} */ passages, /** @type {number} */ tokens) => this.confirmEmbedding(model, passages, tokens),
          // Held to today's embedding budget (a gateway on this PC is free, and isn't).
          left: () => this.embedFree() ? Infinity : this.embedBudget().left(this.embedBudgetSetting()),
          spend: (/** @type {number} */ tokens) => { if (!this.embedFree()) this.embedBudget().spend(tokens); },
          // Paced to the gateway's tokens a minute (a gateway on this PC has no such limit).
          perMinute: () => this.embedFree() ? 0 : this.embedRateSetting(),
          // Yield quietly while the Tool lane is actively sending requests so background embedding doesn't collide with per-minute limits.
          pause: () => !!this.pauseEmbedding?.(),
          onBatch: () => {
            if (this._docsLifetime.signal.aborted) return;
            const { passages, embedded } = index.vectorCount(model);
            progress?.report({ message: `${embedded.toLocaleString("en-US")} of ${passages.toLocaleString("en-US")} passages` });
            if (index.embedding.done - logged >= 320) {
              logged = index.embedding.done;
              this.onDocsLog?.(`docs embeddings: ${embedded.toLocaleString("en-US")} of ${passages.toLocaleString("en-US")} passages · ${index.embedding.runTokens.toLocaleString("en-US")} tokens so far this run`);
            }
          } } : undefined;
        return index.refresh(folders, { ms: 30 * 60_000, embed, signal: controller.signal });
      }).then((/** @type {any} */ result) => {
        if (this._docsLifetime.signal.aborted) return;
        if (result?.unread) this.onDocsLog?.(`docs index: ${result.unread.toLocaleString("en-US")} file${result.unread === 1 ? "" : "s"} couldn't be read this time (in use, or the folder didn't answer): kept as indexed, tried again next time`);
      }, () => {});
    if (this._docsRun?.controller === controller) this._docsRun = null;
    if (this._docsLifetime.signal.aborted) return;
    const embed = model && this.embedder && !held;
    if (embed) {
      // The big run that was started is done: the next big one (a new folder, another model) waits for you again.
      try {
        const now = index.vectorCount(model);
        if (now.embedded >= now.passages && this.embedState().agreed) this.setEmbedState({ agreed: "" });
      } catch { /* the index is closed */ }
    }
    if (embed) {
      // What it cost, for the log (Copy diagnostics): the gateway's own token count.
      const counts = index.vectorCount(model);
      this.onDocsLog?.(`docs embeddings: ${index.embedding.runTokens.toLocaleString("en-US")} tokens this run · ${counts.embedded.toLocaleString("en-US")} of ${counts.passages.toLocaleString("en-US")} passages` +
        (index.embedding.reused || index.embedding.given ? ` · shared folder: ${index.embedding.reused.toLocaleString("en-US")} passages taken, ${index.embedding.given.toLocaleString("en-US")} given` : "") +
        (index.embedding.sharedProblem ? ` · shared folder not used: ${index.embedding.sharedProblem}` : "") +
        (index.embedding.error ? ` · stopped: ${index.embedding.error}` : ""));
    }
  }

  /**
   * Embedding's two switches, kept across restarts in a small file beside the index: `held` (you pressed Stop:
   * nothing is embedded until you press Start) and `agreed` (the embeddings model whose big run you started: it
   * carries on over as many days as the budget takes, without asking again, until it's done).
   * @returns {{held: boolean, agreed: string}}
   */
  embedState() {
    if (!this._embedState) {
      let saved = {};
      try { saved = JSON.parse(fs.readFileSync(this.embedStateFile(), "utf8")) || {}; } catch { saved = {}; }
      this._embedState = { held: saved.held === true, agreed: typeof saved.agreed === "string" ? saved.agreed : "" };
    }
    return this._embedState;
  }

  embedStateFile() {
    return path.join(this.context.globalStorageUri.fsPath, "docs", "embed-state.json");
  }

  /** @param {{held?: boolean, agreed?: string}} change */
  setEmbedState(change) {
    Object.assign(this.embedState(), change);
    try {
      fs.mkdirSync(path.dirname(this.embedStateFile()), { recursive: true });
      fs.writeFileSync(this.embedStateFile(), JSON.stringify(this._embedState), "utf8");
    } catch { /* kept for this session */ }
  }

  /** Start (Settings → Docs / RAG): embedding goes ahead, a big run included, from now until it's done or you stop it. */
  startEmbedding() {
    this.setEmbedState({ held: false, agreed: this.semantic() });
    const index = this.docsIndex();
    if (index) {
      index.embedding.waiting = null;
      // Asked for: sent again even for a model whose vectors came back another size.
      index.resized.delete(this.semantic());
    }
    this.refreshDocs();
  }

  /** Stop: the run in progress ends where it is (what it embedded is kept), and nothing more is sent until Start. */
  stopEmbedding() {
    this.setEmbedState({ held: true });
    this._docsRun?.controller.abort();
    this.refreshDocs(); // the keyword index carries on
  }

  /**
   * A big embedding run (a first build, a new model, many new files) waits for you: it can use a real share of a day's
   * allowance. It isn't asked about in a notification that goes away; Settings → Docs / RAG shows what's waiting, with
   * Start, for as long as it waits. You're told once a session that it's there.
   * @param {string} model @param {number} passages @param {number} tokens
   */
  async confirmEmbedding(model, passages, tokens) {
    if (this.embedState().agreed === model) return true;
    if (this.embedToldFor !== model) {
      this.embedToldFor = model;
      this.onEmbedWaiting?.(passages, tokens);
    }
    return false;
  }

  /** The embeddings model when docs search by meaning is on (Settings → Your docs), else "". */
  semantic() {
    const config = solderSettings();
    return config.get("docsSearch", "keyword") === "hybrid" ? String(config.get("embeddingModel", "")).trim() : "";
  }

  /** The best passages in the docs for a query; a short catch-up of the index first (up to 4 s). */
  async searchDocs(/** @type {string} */ query, /** @type {AbortSignal} */ signal) {
    const lifetime = this._docsLifetime.signal;
    lifetime.throwIfAborted();
    signal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    const folders = this.docsFolders();
    if (!folders.length) throw new ToolError(RESULTS.docsNone);
    const index = this.docsIndex();
    if (!index) throw new ToolError(RESULTS.docsUnavailable);
    const roots = folders.map((folder) => folder.path);
    index.setRoots(roots);
    const stale = roots.some((root) => Date.now() - index.walkedAt(root) > 2 * 60_000);
    const state = index.active ? { files: index.count(), unfinished: true, truncated: false }
      : stale ? await index.refresh(roots, { ms: 4000, signal }) : { files: index.count(), unfinished: false, truncated: false };
    lifetime.throwIfAborted();
    // By meaning too, once there are vectors: the query's own vector (one small request), merged with the keyword ranking.
    let meaning = null;
    const model = this.semantic();
    const counts = model && this.embedder ? index.vectorCount(model) : null;
    // Passages without vectors (a file changed or was added since the last run): kick off the background run once,
    // unless the user stopped it, a big run is waiting, today's budget is paused, or embedding stopped on an error.
    if (counts && counts.embedded < counts.passages && !index.active && !this.embedState().held
      && !index.embedding.waiting && !index.embedding.paused && !index.embedding.error) {
      this._root._docsTimer ??= setTimeout(() => {
        this._root._docsTimer = undefined;
        if (!lifetime.aborted) this.refreshDocs();
      }, 0);
    }
    if (counts && counts.embedded) {
      const cacheKey = `${model}\0${query}`;
      /** @type {Map<string, number[]>} */
      const qCache = (this._queryVectors ??= new Map());
      const cached = qCache.get(cacheKey);
      if (cached) {
        // Refresh LRU order without paying another /embeddings round trip.
        qCache.delete(cacheKey);
        qCache.set(cacheKey, cached);
        meaning = { vector: cached, model, floor: meaningFloor(solderSettings().get("meaningFloor", 0)) };
      } else if (!this.embedFree() && this.isExhausted?.()) {
        this.onDocsLog?.("docs search by meaning skipped (daily allowance used up): keywords only");
      } else {
        try {
          const { vectors, tokens } = await this.embedder(model, [query], AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
          lifetime.throwIfAborted();
          if (qCache.size >= 64) qCache.delete(qCache.keys().next().value);
          qCache.set(cacheKey, vectors[0]);
          // How near a passage must be to count: Solder's own floor, or yours.
          meaning = { vector: vectors[0], model, floor: meaningFloor(solderSettings().get("meaningFloor", 0)) };
          // Counted, but a search is never held back by the budget. A gateway that gives no count: about four characters
          // a token, as the docs index estimates it.
          if (!this.embedFree()) this.embedBudget().spend(Number(tokens) > 0 ? Number(tokens) : Math.ceil(query.length / 4));
          this.onDocsLog?.(`docs search by meaning · ${tokens} tokens`);
        } catch (error) {
          if (signal.aborted) throw error;
          this.onDocsLog?.(`docs search by meaning failed, keywords only: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const reader = index.search(query, undefined, meaning ? { ...meaning, signal } : null);
    this._docsReaders.add(reader);
    const hits = await reader.finally(() => this._docsReaders.delete(reader));
    lifetime.throwIfAborted();
    // What the best match scored, for tuning the floor by; nothing near enough means the keywords alone answered.
    const near = meaning ? index.lastNearest : null;
    if (near) this.onDocsLog?.(near.kept ? `docs search by meaning · best similarity ${near.best.toFixed(3)} · ${near.kept} at or above the floor (${near.floor})`
      : `docs search by meaning · best similarity ${near.best.toFixed(3)}, below the floor (${near.floor}): keywords only`);
    if (near && !near.kept) meaning = null;
    const observed = { incomplete: !!state.unfinished, clipped: !!state.truncated };
    const notes = [state.unfinished ? RESULTS.docsBuilding(state.files) : "", state.truncated ? RESULTS.docsTruncated : ""].filter(Boolean);
    if (!hits.length) return { observed, output: [RESULTS.docsNoMatches(query), ...notes].join("\n\n"), summary: `Searched docs for "${short(query)}" · no matches` };
    const vague = meaning ? null : loose(hits, query);
    const lines = hits.map((hit) => `${hit.path} · ${hit.location}${hit.heading ? ` · ${hit.heading}` : ""}\n  ${hit.excerpt}`);
    return { observed, output: RESULTS.docsHits(query, hits.length) + "\n\n" + lines.join("\n\n")
      + (vague ? "\n\n" + RESULTS.docsLoose(vague.best, vague.of) : "") + (notes.length ? "\n\n" + notes.join("\n") : ""),
      summary: `Searched docs for "${short(query)}" · ${hits.length} passage${hits.length === 1 ? "" : "s"}` };
  }

  /** Lines matching this whole-word/path-boundary stem (or a prebuilt regex when `rawPattern` is true) under a folder, as path:line:text.
   * @param {string} root @param {string} text @param {boolean} [rawPattern] */
  textLines(root, text, rawPattern = false) {
    const rg = this.ripgrep();
    const query = rawPattern ? text : (() => { const edge = nameChars(text); return `(?:^|[^${edge}])${escapeRegex(text)}(?:$|[^${edge}])`; })();
    const signal = AbortSignal.timeout(15_000);
    return rg ? this.searchWithRipgrep(rg, root, query, true, undefined, signal, false, { ignoreCase: true })
      : this.searchInJs(root, query, true, undefined, false, { ignoreCase: true, signal });
  }

  /**
   * Bounded, non-recursive scan of regular non-symlink sibling files in an external/scratch folder for move hints.
   * Never follows links, never descends into nested trees, and never touches unrelated workspace folders.
   * @param {string} parentDir @param {string} pattern @param {string[]} excludeFulls
   * @returns {Promise<{checked: boolean, lines: string[]}>}
   */
  async siblingMentions(parentDir, pattern, excludeFulls) {
    if (!parentDir || path.parse(parentDir).root === parentDir) return { checked: false, lines: [] };
    /** @type {fs.Dirent[]} */
    let entries;
    try { entries = await fs.promises.readdir(parentDir, { withFileTypes: true }); }
    catch { return { checked: false, lines: [] }; }
    const excluded = new Set(excludeFulls.map((p) => path.resolve(p).toLowerCase()));
    const files = entries
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
      .map((entry) => path.join(parentDir, entry.name))
      .filter((full) => !excluded.has(path.resolve(full).toLowerCase()));
    const MAX_EXTERNAL_SIBLINGS = 200;
    const cappedFiles = files.slice(0, MAX_EXTERNAL_SIBLINGS);
    let re;
    try { re = new RegExp(pattern, "i"); } catch { return { checked: false, lines: [] }; }
    /** @type {string[]} */
    const lines = [];
    const cap = MOVE_MENTIONS + 20;
    for (let i = 0; i < cappedFiles.length && lines.length < cap; i += 8) {
      const batch = cappedFiles.slice(i, i + 8);
      const hits = await Promise.all(batch.map(async (full) => {
        try {
          const st = await fs.promises.stat(full);
          if (st.size > 1_000_000) return [];
          const text = decodeText(await fs.promises.readFile(full));
          if (text === null || text.includes("\u0000")) return [];
          const shown = this.shown(full);
          const out = [];
          const rawLines = text.split(/\r\n|\r|\n/);
          for (let ln = 0; ln < rawLines.length; ln++) {
            if (re.test(rawLines[ln])) {
              out.push(`${shown}:${ln + 1}:${rawLines[ln].length > 300 ? rawLines[ln].slice(0, 300) + "…" : rawLines[ln]}`);
              if (out.length >= cap) break;
            }
          }
          return out;
        } catch { return []; }
      }));
      for (const list of hits) {
        for (const line of list) {
          lines.push(line);
          if (lines.length >= cap) break;
        }
        if (lines.length >= cap) break;
      }
    }
    return { checked: true, lines };
  }

  /** VS Code's own rg.exe, or null (then a JS search is used). */
  ripgrep() {
    if (this._rg !== undefined) return this._rg;
    const app = vscode.env?.appRoot;
    if (!app) { this._rg = null; return null; }
    const exe = process.platform === "win32" ? "rg.exe" : "rg";
    const candidates = [
      path.join(app, "node_modules.asar.unpacked", "@vscode", "ripgrep-universal", "bin", `${process.platform}-${process.arch}`, exe),
      path.join(app, "node_modules.asar.unpacked", "@vscode", "ripgrep", "bin", exe),
      path.join(app, "node_modules", "@vscode", "ripgrep", "bin", exe),
    ];
    this._rg = candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
    return this._rg;
  }

  /**
   * A Word, Excel or PowerPoint file given as search's path: its text as read_file and the docs index read it, so the
   * line numbers fit read_file's. @param {any} file @param {string} query @param {boolean} regex @param {boolean} filesOnly @param {AbortSignal} [signal]
   */
  async searchOffice(file, query, regex, filesOnly, signal) {
    const text = await documentText(file.full, { offload: true, signal }).catch(() => null);
    if (text === null) throw new ToolError(RESULTS.notText(file.shown));
    const lines = await this.searchInJs(path.dirname(file.full), query, regex, undefined, false, { count: filesOnly, signal, text: { file: file.full, text } });
    const observed = { path: file.shown, extracted: true, incomplete: !!signal?.aborted };
    if (!lines.length) return { observed, output: RESULTS.noMatches(query, file.shown), summary: `Searched "${short(query)}" · no matches` };
    if (filesOnly) {
      const cut = lines[0].lastIndexOf(":");
      return { observed, output: `${lines[0].slice(0, cut)} (${lines[0].slice(cut + 1)})`, summary: `Searched "${short(query)}" · 1 file` };
    }
    const more = lines.length > MAX_SEARCH_LINES;
    return { observed: { ...observed, clipped: more }, output: lines.slice(0, MAX_SEARCH_LINES).join("\n") + (more ? "\n\n" + RESULTS.searchCapped(MAX_SEARCH_LINES) : ""),
      summary: `Searched "${short(query)}" · ${more ? MAX_SEARCH_LINES + "+" : lines.length} lines` };
  }

  /**
   * @param {{target?: string, count?: boolean, ignoreCase?: boolean, signal?: AbortSignal, crlf?: boolean, multiline?: boolean}} [options] what to search in root ("." for all of it, else one file
   * there), and whether to count each file's matching lines (path:count) instead of listing them
   * @returns {Promise<string[]>}
   */
  searchWithRipgrep(/** @type {string} */ rg, /** @type {string} */ root, /** @type {string} */ query,
    /** @type {boolean} */ regex, /** @type {string | undefined} */ glob, /** @type {AbortSignal} */ signal, caseSensitive = false, options = {}) {
    const target = options.target || ".";
    const one = target !== ".";
    const isLiteralMultiline = !regex && query.includes("\n");
    const effectiveRegex = regex || isLiteralMultiline;
    const effectiveQuery = isLiteralMultiline ? literalMultilineRegex(query) : query;
    const useMultiline = Boolean(options.multiline || isLiteralMultiline || (regex && patternIsMultiline(query)));
    const useCrlf = options.crlf !== false;
    const caseFlag = caseSensitive ? "--case-sensitive" : options.ignoreCase ? "--ignore-case" : "--smart-case";
    const args = ["--line-number", "--no-heading", "--with-filename", "--color", "never", caseFlag, "--max-columns", "300",
      "--max-columns-preview", "--no-messages"];
    if (useCrlf) args.push("--crlf");
    if (useMultiline) args.push("-U");
    // A file asked for by name is searched whatever its size, and as far as the line limit (a long log); in a folder,
    // big files are skipped and each file gives at most MAX_PER_FILE lines (+1 to detect overflow). A count counts all.
    if (!one) args.push("--max-filesize", "5M");
    if (options.count) args.push("--count");
    else args.push("--max-count", one ? String(MAX_SEARCH_LINES + 1) : String(MAX_PER_FILE + 1));
    if (!effectiveRegex) args.push("--fixed-strings");
    // As find_files reads a glob: any case, backslashes as slashes, and a folder (or "folder/") as everything in it.
    if (glob && !one) args.push("--glob-case-insensitive", "--glob", rgGlob(root, String(glob)));
    // Paths printed with "/" (only the paths: a matched line's own backslashes are its text, kept as they are).
    args.push("--path-separator", "/", "--regexp", effectiveQuery, "--", target);
    return new Promise((resolve, reject) => {
      const child = spawn(rg, args, { cwd: root, windowsHide: true, signal });
      let out = "";
      let errors = "";
      let timedOut = false;
      let capped = false;
      // Whether the spawn failed and the fallback search gives the answer (close then comes too, with nothing).
      let fallingBack = false;
      // A character split between two chunks is decoded whole.
      const outText = new StringDecoder("utf8");
      const errorText = new StringDecoder("utf8");
      child.stdout.on("data", (chunk) => {
        if (out.length < 2_000_000) {
          out += outText.write(chunk);
          if (out.length >= 2_000_000) { capped = true; child.kill(); }
        }
      });
      child.stderr.on("data", (chunk) => { errors += errorText.write(chunk); });
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, SEARCH_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        fallingBack = true;
        if (signal.aborted) { reject(new ToolError(RESULTS.stopped)); return; }
        this._rg = null; // blocked or missing: fall back from now on
        this.searchInJs(root, query, regex, glob, caseSensitive, { ...options, signal }).then((lines) => { /** @type {any} */ (lines).shownPaths = true; resolve(lines); }, reject);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (fallingBack) return;
        if (out.length < 2_000_000) out += outText.end();
        else if (capped) { const cut = out.lastIndexOf("\n"); if (cut > 0) out = out.slice(0, cut); }
        errors += errorText.end();
        if (code === 2 && !out) {
          // ripgrep forbids explicit \r patterns (e.g. ^same\r?$) under --crlf; retry once without --crlf.
          if (useCrlf && /literal "\\r" is not allowed/i.test(errors)) {
            this.searchWithRipgrep(rg, root, query, regex, glob, signal, caseSensitive, { ...options, crlf: false }).then(resolve, reject);
            return;
          }
          // ripgrep forbids literal \n without -U; retry once with -U enabled.
          if (!useMultiline && /literal "\\n" is not allowed/i.test(errors)) {
            this.searchWithRipgrep(rg, root, query, regex, glob, signal, caseSensitive, { ...options, multiline: true }).then(resolve, reject);
            return;
          }
          const lines = errors.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          // Never tell a regex: false caller to fix a regex if an unsupported pattern still fails.
          if (!regex) {
            const first = lines[0] || "";
            reject(new ToolError(!first || /regex/i.test(first) ? RESULTS.searchFailed : first));
            return;
          }
          // ripgrep explains a bad pattern on the lines after "regex parse error:"; keep the explanation.
          if (/regex parse error/i.test(errors)) { reject(new ToolError(RESULTS.badRegex + (lines.length > 1 ? ` (${lines[lines.length - 1].replace(/^error:\s*/i, "")})` : ""))); return; }
          reject(new ToolError(lines[0] || RESULTS.searchFailed));
          return;
        }
        // Stopped at the time limit: what it found so far isn't the whole answer, and nothing found isn't "none".
        if (timedOut && !capped && !out.trim()) { reject(new ToolError(RESULTS.searchTimedOut(SEARCH_MS / 1000))); return; }
        let lines = out.split(/\r?\n/).filter(Boolean).map((line) => line.replace(/^\.[\\/]/, ""));
        /** @type {string[]} */
        const busyFiles = [];
        if (!one && !options.count) {
          /** @type {Map<string, number>} */
          const perFile = new Map();
          const kept = [];
          for (const line of lines) {
            const m = /^(.+?):\d+:/.exec(line);
            if (!m) { kept.push(line); continue; }
            const seen = (perFile.get(m[1]) || 0) + 1;
            perFile.set(m[1], seen);
            if (seen <= MAX_PER_FILE) kept.push(line);
            else if (seen === MAX_PER_FILE + 1) busyFiles.push(m[1]);
          }
          lines = kept;
        }
        const shown = !options.count && lines.some((line) => line.endsWith(RG_OMITTED)) ? aroundLongMatches(lines, root, query, regex, caseSensitive) : lines;
        if (timedOut && !capped) /** @type {any} */ (shown).incomplete = true;
        if (capped) /** @type {any} */ (shown).capped = true;
        if (busyFiles.length) /** @type {any} */ (shown).busyFiles = busyFiles;
        resolve(shown);
      });
    });
  }

  /**
   * The search with no ripgrep. Paths come out as the model sees them.
   * @param {{target?: string, count?: boolean, ignoreCase?: boolean, signal?: AbortSignal, text?: {file: string, text: string}}} [options] as searchWithRipgrep's;
   * text: search this text, as this file's, instead of reading files
   * @returns {Promise<string[]>}
   */
  async searchInJs(/** @type {string} */ root, /** @type {string} */ query, /** @type {boolean} */ regex,
    /** @type {string | undefined} */ glob, caseSensitive = false, options = {}) {
    const isLiteralMultiline = !regex && query.includes("\n");
    const multiline = isLiteralMultiline || (regex && patternIsMultiline(query));
    const flags = caseSensitive ? "" : options.ignoreCase ? "i" : /[A-Z]/.test(query) ? "" : "i";
    const pat = isLiteralMultiline ? literalMultilineRegex(query) : regex ? query : escapeRegex(query);
    try { new RegExp(pat, multiline ? flags + "m" : flags); } catch { throw new ToolError(regex ? RESULTS.badRegex : RESULTS.searchFailed); }
    if (options.signal?.aborted) throw new ToolError(RESULTS.stopped);
    const one = options.text ? options.text.file : options.target && options.target !== "." ? path.join(root, options.target) : "";
    const files = one ? [{ fsPath: one }] : await this.listFiles(root, globOf(glob ? rgGlob(root, glob) : "**/*"), 5000, options.signal);
    if (options.signal?.aborted) throw new ToolError(RESULTS.stopped);
    const items = files.map((uri) => (options.text
      ? { shown: options.shownAs || this.shown(uri.fsPath), text: options.text.text }
      : { shown: options.shownAs || this.shown(uri.fsPath), file: uri.fsPath }));
    /** @type {{badRegex?: boolean, lines: string[], busyFiles: string[], timedOut: boolean}} */
    let res;
    try {
      res = await runWorkerTask("regexSearch", {
        pattern: pat,
        flags,
        multiline,
        items,
        one: !!one,
        countOnly: !!options.count,
        maxPerFile: MAX_PER_FILE,
        maxLines: MAX_SEARCH_LINES,
        maxFound: MAX_FOUND,
        maxFileBytes: one ? 20 * 1024 * 1024 : 1_000_000,
        deadlineMs: SEARCH_MS,
      }, { timeoutMs: SEARCH_MS + 500, signal: options.signal });
    } catch (error) {
      if (error instanceof WorkerAbortError || options.signal?.aborted) throw new ToolError(RESULTS.stopped);
      if (error instanceof WorkerTimeoutError) throw new ToolError(RESULTS.searchTimedOut(SEARCH_MS / 1000));
      throw error;
    }
    if (res.badRegex) throw new ToolError(regex ? RESULTS.badRegex : RESULTS.searchFailed);
    const lines = res.lines || [];
    if (res.timedOut && !lines.length) throw new ToolError(RESULTS.searchTimedOut(SEARCH_MS / 1000));
    if (res.timedOut) /** @type {any} */ (lines).incomplete = true;
    if (res.busyFiles?.length) /** @type {any} */ (lines).busyFiles = res.busyFiles;
    return lines;
  }

  // ----------------------------------------------------------------- find_files --

  /**
   * Files under `root` matching a glob, regardless of case. VS Code's file search first (it knows files.exclude);
   * when it finds nothing, a direct walk of the folder (bounded), since on some network shares it came back empty
   * for files that were there. @param {string} root @param {string} glob @param {number} max
   * @param {AbortSignal} [signal] @param {boolean} [alsoFolder] @param {Set<string>} [dirs]
   * @returns {Promise<{fsPath: string}[]>}
   */
  async listFiles(root, glob, max, signal, alsoFolder = false, dirs) {
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    // Inside braces a comma would split a literal filename into alternatives.
    const name = alsoFolder ? glob.replace(/,/g, "[,]") : glob;
    const include = alsoFolder ? "{" + name + "," + name + "/**}" : glob;
    let found = [];
    const source = signal && vscode.CancellationTokenSource ? new vscode.CancellationTokenSource() : undefined;
    const stop = () => source?.cancel();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      found = await vscode.workspace.findFiles(new vscode.RelativePattern(root, caseless(include)), undefined, max, source?.token);
      // Descendants can fill the entire combined page before a deeper exact file appears.
      if (alsoFolder && found.length >= max && !signal?.aborted) {
        const exact = await vscode.workspace.findFiles(new vscode.RelativePattern(root, caseless(glob)), undefined, max, source?.token);
        if (exact.length) found = exact;
      }
    } catch { found = []; /* one bounded walk instead */ }
    finally { signal?.removeEventListener("abort", stop); source?.dispose(); }
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (found.length) return filesWithin(root, found, signal);
    const home = this.rootOf(root) || root;
    const exclude = vscode.workspace.getConfiguration("files", vscode.Uri.file(root)).get("exclude", {});
    const files = await walkFiles(root, globPattern(include), max, { signal, home, exclude, dirs, glob, alsoFolder });
    // Verify live containment of unique matched parent directories so a directory replaced with a junction mid-walk never leaks outside files.
    return verifyWalkedFiles(root, files, signal);
  }

  async findFiles(/** @type {any} */ args, /** @type {AbortSignal} */ signal) {
    const roots = this.searchRoots();
    if (!roots.length) throw new ToolError(RESULTS.noWorkspace);
    const rawGlob = String(args.glob ?? "").trim();
    const clean = rawGlob.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const plain = !!clean && clean !== "." && !/[*?[\]{}]/.test(clean);
    // Keep the top-level folder shortcut. Otherwise look for files and
    // descendants together, preferring exact files across all roots.
    let folder = plain && /[\\/]$/.test(rawGlob);
    if (plain && !folder && clean !== ".." && !clean.includes("/")) {
      for (const root of roots) {
        if (signal?.aborted) throw new ToolError(RESULTS.stopped);
        try { if ((await fs.promises.lstat(path.join(root, clean))).isDirectory()) { folder = true; break; } } catch { /* absent */ }
      }
    }
    const glob = folder ? clean + "/**" : !clean || clean === "." ? "**/*" : globOf(rawGlob);
    const exact = plain && !folder ? globPattern(glob) : null;
    const dirs = new Set();
    const direct = [], nested = [];
    for (const root of roots) {
      const files = await this.listFiles(root, glob, MAX_FOUND + 1, signal, !!exact, dirs);
      for (const uri of files) {
        if (!exact || exact.test(path.relative(root, uri.fsPath).split(path.sep).join("/"))) direct.push(uri);
        else nested.push(uri);
      }
      if (direct.length > MAX_FOUND) break;
    }
    if (this.location && !await this.location.currentAsync(undefined, signal)) throw new ToolError(TEXTS.targetChanged);
    const uris = direct.length ? direct : nested;
    const shown = uris.map((uri) => this.shown(uri.fsPath)).sort((a, b) => a.localeCompare(b));
    if (!shown.length) return { output: RESULTS.noFiles(args.glob), summary: `Found no ${args.glob}` };
    const more = shown.length > MAX_FOUND;
    let foldersNote = "";
    if (more) {
      for (const uri of uris) {
        const root = roots.find(r => within(uri.fsPath, r));
        const parts = root && path.relative(root, uri.fsPath).split(path.sep);
        if (parts && parts.length > 1) dirs.add(parts[0] + "/");
      }
      if (dirs.size) foldersNote = `\nTop-level folders: ${[...dirs].sort((a, b) => a.localeCompare(b)).slice(0, 30).join(", ")}`;
    }
    return { observed: { clipped: more }, output: shown.slice(0, MAX_FOUND).join("\n") + (more ? "\n\n" + RESULTS.filesCapped(MAX_FOUND) + foldersNote : ""),
      summary: `Found ${more ? MAX_FOUND + "+" : shown.length} file${shown.length === 1 ? "" : "s"} · ${args.glob}` };
  }

  // File operations are recorded before optional diagnostics. A provider may reject after
  // changing the file. Retain the backup in that case and require confirmation to restore.
  /** @param {any} ctx @param {any} change @param {string | undefined} diskBefore
   * @param {(markMutating: () => void) => Promise<string>} apply @param {string} before
   * @param {string} [resolvedTarget] @param {boolean} [leafNative] @param {{depth: number, digest: string} | null} [preBackupAnchor] */
  async commitText(ctx, change, diskBefore, apply, before, resolvedTarget, leafNative = false, preBackupAnchor = null) {
    // Process queued Stop and editor changes, then verify unchanged disk bytes and capture a fresh
    // pre-write directory chain in parallel BEFORE the final synchronous checks and mutation.
    await new Promise(resolve => setImmediate(resolve));
    const anchorRoot = this.rootOf(change.path);
    const wantPlainAnchor = !!anchorRoot && process.platform === "win32" && /^[a-z]:\\/i.test(change.path);
    const [preDisk, prePlainAnchor] = await Promise.all([
      diskBefore !== undefined ? safeReadDigestAsync(change.path) : Promise.resolve(undefined),
      wantPlainAnchor ? directoryAnchorAsync(change.path, anchorRoot) : Promise.resolve(null),
    ]);
    if (diskBefore !== undefined && preDisk !== diskBefore) throw new ToolError(TEXTS.targetChanged);
    // Reject if any parent directory along the target chain was replaced during rulesFirstAsync or backup.
    if (preBackupAnchor && (!prePlainAnchor || prePlainAnchor.digest !== preBackupAnchor.digest)) {
      this._invalidatePathCaches();
      throw new ToolError(TEXTS.targetChanged);
    }
    const expectedAnchor = preBackupAnchor || prePlainAnchor;
    // Final synchronous checks immediately before starting the write (never yield between here and apply).
    const blocked = ctx.guard?.();
    if (blocked) throw new ToolError(blocked.output);
    if (ctx.signal?.aborted) throw new ToolError(TEXTS.notRunStopped);
    if (!ctx.guard && this.location && !this.location.current()) throw new ToolError(TEXTS.targetChanged);
    this.openTarget(change.path);
    // Prefer the fresh resolution from guard(true) when available, else re-resolve live (never reuse a pre-wait realpath).
    const freshResolved = ctx.guard ? ctx.resolved : undefined;
    const freshReal = freshResolved?.real ?? realPath(change.path);
    const freshLeafNative = freshResolved ? !!freshResolved.leafNative : leafNative;
    change.targets = [freshReal];
    const isMappedNet = wantPlainAnchor && (isNetwork(resolvedTarget || "") || isNetwork(freshReal));
    /** Verify the target parent directory chain still matches `expectedAnchor` before document.save(). */
    const checkParentAnchor = expectedAnchor && anchorRoot ? async () => {
      const now = await directoryAnchorAsync(change.path, anchorRoot);
      if (!now || now.digest !== expectedAnchor.digest) {
        this._invalidatePathCaches();
        return false;
      }
      return true;
    } : undefined;
    /** @param {boolean} [checkUnchanged] */
    const recordAnchor = async (checkUnchanged = false) => {
      if (!anchorRoot) return true;
      if (!change.anchor) {
        const anchor = destinationAnchor(change.path, anchorRoot, !change.created && freshLeafNative);
        if (anchor) change.anchor = anchor;
      }
      if (!change.anchor && !change.plainAnchor && isMappedNet) {
        const postPlain = await directoryAnchorAsync(change.path, anchorRoot);
        if (checkUnchanged && expectedAnchor && (!postPlain || postPlain.digest !== expectedAnchor.digest)) {
          this._invalidatePathCaches();
          return false;
        }
        if (postPlain) change.plainAnchor = postPlain;
      } else if (checkUnchanged && wantPlainAnchor && expectedAnchor) {
        const postPlain = await directoryAnchorAsync(change.path, anchorRoot);
        if (!postPlain || postPlain.digest !== expectedAnchor.digest) {
          this._invalidatePathCaches();
          return false;
        }
      }
      return true;
    };
    const prevPreDiskVerified = ctx._preDiskVerified;
    const prevCheckParentAnchor = ctx._checkParentAnchor;
    ctx._preDiskVerified = true;
    ctx._checkParentAnchor = checkParentAnchor;
    let mutating = false;
    let saved;
    try {
      saved = await apply(() => { mutating = true; });
      change.after = hash(saved);
      change.afterCode = hash(stripSignatureBlock(saved));
    } catch (error) {
      if (!mutating || error instanceof SaveReverted) {
        if (!(error instanceof ToolError)) throw new ToolError(RESULTS.notWritable(change.shown));
        throw error;
      }
      if (change.created && /** @type {any} */ (error)?.code === "EEXIST") throw new ToolError(TEXTS.targetChanged);
      if (error instanceof UnsavedEdit) {
        change.uncertain = true;
        await recordAnchor(false);
        await ctx.onChange?.(change);
        return { failed: true, change, output: error.message, summary: "Check unsaved edit: " + change.shown };
      }
      if (error instanceof SaveUncertain || error instanceof SavedOtherwise) {
        change.uncertain = true;
        await recordAnchor(false);
        await ctx.onChange?.(change);
        return { failed: true, change, output: RESULTS.checkSave(change.shown), summary: "Check file: " + change.shown };
      }
      // Unexpected error after mutation started: compare actual disk bytes (not timestamps, IDs or dirty version).
      const diskNow = await safeReadDigestAsync(change.path);
      const diskSame = diskBefore !== undefined ? diskNow === diskBefore : (change.created ? diskNow === undefined : false);
      if (diskSame) {
        if (!(error instanceof ToolError)) throw new ToolError(RESULTS.notWritable(change.shown));
        throw error;
      }
      change.uncertain = true;
      await recordAnchor(false);
      await ctx.onChange?.(change);
      return { failed: true, change, output: RESULTS.checkSave(change.shown), summary: "Check file: " + change.shown };
    } finally {
      ctx._preDiskVerified = prevPreDiskVerified;
      ctx._checkParentAnchor = prevCheckParentAnchor;
    }
    const anchorStable = await recordAnchor(true);
    if (!anchorStable) {
      change.uncertain = true;
      await ctx.onChange?.(change);
      return { failed: true, change, output: RESULTS.checkSave(change.shown), summary: "Check file: " + change.shown };
    }
    // Only a successful commit supplies text evidence. It never goes on the Undo record.
    await ctx.onChange?.(change, SIGNED.test(before) || SIGNED.test(saved) ? undefined : { before, after: saved });
    return null;
  }

  // ------------------------------------------------------------------ edit_file --

  /** Capture the live pre-backup parent directory chain before rules/backup. Distinguishes genuinely absent
   * directories (when creating a new file in new folders) from transient metadata failures (EIO/EBUSY/EACCES):
   * retries once asynchronously on transient failure and fails cleanly if it still cannot be sampled, so a transient
   * error never silently disables the parent-replacement check. Zero extra calls on healthy shares.
   * @param {any} file @param {boolean} existingFile */
  async _samplePreBackupAnchor(file, existingFile) {
    const anchorRoot = this.rootOf(file.full);
    if (!anchorRoot || process.platform !== "win32" || !/^[a-z]:\\/i.test(file.full)) return null;
    /** @type {{status?: string}} */
    let info = {};
    let anchor = await directoryAnchorAsync(file.full, anchorRoot, info);
    if (anchor) return anchor;
    if (info.status === "symlink") return null;
    if (info.status === "missing" && !existingFile) return null;
    // Transient metadata error (or existing file's parent unexpectedly missing): retry once asynchronously.
    info = {};
    anchor = await directoryAnchorAsync(file.full, anchorRoot, info);
    if (anchor) return anchor;
    if (info.status === "symlink") return null;
    if (info.status === "missing" && !existingFile) return null;
    this._invalidatePathCaches();
    throw new ToolError(info.status === "missing" ? TEXTS.targetChanged : RESULTS.notWritable(file.shown));
  }

  /**
   * @param {any} args @param {any} chat
   * @param {{group: string, more: boolean}} [hint] the reply this edit is in, and whether it edits this file again later
   * (then the problems check waits for that last edit, against the file as it was before the first)
   */
  async editFile(args, chat, hint, /** @type {any} */ ctx = {}) {
    const file = ctx.resolved || this.resolve(args.path);
    const { document, text, old, found, diskBefore, mixedClosed, isBgClosed, raw, rawText, rawNext, diskMixedEol } = await this.plannedEdit(args, ctx.signal, file);
    const preBackupAnchor = await this._samplePreBackupAnchor(file, true);
    // A folder with rules the model hadn't seen when it wrote this: they come back, and the edit waits for its next call.
    const rules = await this.rulesFirstAsync(file, chat, ctx.signal, ctx);
    if (rules) return rules;
    const { start, length, replaced } = found;
    const shiftNote = found.note;
    const hadUnsaved = Boolean(document?.isDirty);
    const before = this.baseline(file, hint);
    /** @type {any} */
    const change = { path: file.full, shown: file.shown, backup: "", created: false, after: "", afterCode: "" };
    const saveMeta = { diskMixedEol: Boolean(diskMixedEol) };
    let uncertain;
    if (mixedClosed && raw && rawText !== undefined && rawNext !== undefined) {
      const nextBytes = encodeExact(raw, rawNext);
      if (!nextBytes) throw new ToolError(RESULTS.legacyEncoding);
      change.backup = await this.backupBytes(chat, file, raw);
      change.rawBackup = true;
      change.mixedEol = true;
      change.bytesAfter = hashBytes(nextBytes);
      if (!hasUtfBom(raw) && isWindows1252(raw)) change.windows1252 = true;
      uncertain = await this.commitText(ctx, change, diskBefore, async (markMutating) => {
        const live = this.openTarget(file.full);
        if (live && (!isBgClosed || live.isDirty || shownInEditor(file.full))) throw new ToolError(TEXTS.targetChanged);
        replaceClosedBytes(file.full, raw, nextBytes, markMutating);
        return rawNext;
      }, rawText, file.real, file.leafNative, preBackupAnchor);
    } else {
      const doc = /** @type {vscode.TextDocument} */ (document);
      const next = text.slice(0, start) + replaced + text.slice(start + length);
      keepsText(doc, next);
      change.backup = await this.backup(chat, file, text);
      const prevSaveMeta = ctx._saveMeta;
      ctx._saveMeta = saveMeta;
      try {
        uncertain = await this.commitText(ctx, change, diskBefore, async (markMutating) => {
          if (doc.getText() !== text || doc.isClosed) throw new ToolError(TEXTS.targetChanged);
          const edit = new vscode.WorkspaceEdit();
          edit.replace(doc.uri, new vscode.Range(doc.positionAt(start), doc.positionAt(start + length)), replaced);
          return applyAndSaveText(edit, file, doc, text, next, diskBefore, change, ctx, () => this.openTarget(file.full), markMutating);
        }, text, file.real, file.leafNative, preBackupAnchor);
      } finally {
        ctx._saveMeta = prevSaveMeta;
      }
    }
    if (uncertain) return uncertain;
    const removed = lineCount(old);
    const added = lineCount(replaced);
    const problems = await this.problemsAfter(file, before, hint, chat, String(args.path)).catch((error) => {
      if (!ctx.onChange) throw error;
      return null;
    });
    if (!problems) return { failed: true, change, output: TEXTS.diagnosticsFailed, summary: "Saved without diagnostics: " + file.shown };
    const eolNote = !mixedClosed && saveMeta.diskMixedEol && document
      ? RESULTS.mixedEolNormalized(document.eol === vscode.EndOfLine.CRLF ? "CRLF" : "LF")
      : "";
    const extraNotes = (hadUnsaved ? RESULTS.savedUnsaved : "") + eolNote;
    const result = this._edited(file, change, text, removed, added, start, shiftNote + extraNotes, problems);
    // Every place at once (replace_all): how many, and where, in place of the one range.
    if (found.places) {
      result.output = RESULTS.editedAll(file.shown, found.places.length, found.places.slice(0, 12)) + extraNotes + problems.text + (SIGNED.test(text) ? "\n" + RESULTS.signatureBroken : "");
      result.summary = `Edited ${file.shown} · ${found.places.length} place${found.places.length === 1 ? "" : "s"}` + problems.summary;
    }
    return result;
  }

  /**
   * Where an edit would go and what it would put there, worked out exactly as the edit works it out (it is the edit's
   * own first half): so what a preview shows before you allow a change is what the change then does. Throws what the
   * edit would (no such file, old_text not found or found more than once).
   * @param {any} args
   */
  async plannedEdit(args, /** @type {AbortSignal | undefined} */ signal = undefined, file = this.resolve(args.path)) {
    this.assertNotBuiltin(file);
    await this.mustBeFile(file);
    const already = this.openTarget(file.full);
    const bgSet = (this._root || this)._bgClosedMixed;
    const fileKey = file.full.toLowerCase();
    const isBgClosed = !!already && !already.isDirty && !shownInEditor(file.full) && !!bgSet?.has(fileKey);
    if (!already || isBgClosed) {
      let raw;
      try { raw = await readHandleBytesAsync(file.full); }
      catch { throw new ToolError(RESULTS.unverified(file.shown)); }
      const decoded = decodeText(raw);
      if (decoded !== null && hasMixedEol(decoded)) {
        const roundTrip = encodeExact(raw, decoded);
        if (!roundTrip || Buffer.compare(roundTrip, raw) !== 0) {
          throw new ToolError(RESULTS.unverified(file.shown, "lossy encoding or malformed bytes"));
        }
        const { lfText, crlfLfPos } = normalizeWithOffsetMap(decoded);
        const planned = planEdit(file.shown, lfText, args, "\n");
        const rawNext = applyMixedEolPlan(decoded, lfText, crlfLfPos, args, planned);
        return {
          file, document: /** @type {vscode.TextDocument | null} */ (null), text: lfText, eol: "\n",
          diskBefore: hashBytes(raw), mixedClosed: true, isBgClosed, raw, rawText: decoded, rawNext, diskMixedEol: false,
          ...planned,
        };
      }
      if (isBgClosed) bgSet?.delete(fileKey);
      const document = already ?? await vscode.workspace.openTextDocument(file.uri);
      if (!sameEditorPath(document.uri.fsPath, file.full)) throw new ToolError(TEXTS.targetChanged);
      const diskBefore = await freshen(document, file, signal, raw);
      const text = document.getText();
      const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
      return {
        file, document, text, eol, diskBefore, mixedClosed: false, isBgClosed: false,
        raw: /** @type {Buffer | undefined} */ (undefined), rawText: /** @type {string | undefined} */ (undefined),
        rawNext: /** @type {string | undefined} */ (undefined), diskMixedEol: false,
        ...planEdit(file.shown, text, args, eol),
      };
    }
    bgSet?.delete(fileKey);
    const document = await vscode.workspace.openTextDocument(already.uri);
    if (!sameEditorPath(document.uri.fsPath, file.full)) throw new ToolError(TEXTS.targetChanged);
    const freshMeta = { mixedEol: false };
    const diskBefore = await freshen(document, file, signal, undefined, freshMeta);
    const text = document.getText();
    const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    return {
      file, document, text, eol, diskBefore, mixedClosed: false, isBgClosed: false,
      raw: /** @type {Buffer | undefined} */ (undefined), rawText: /** @type {string | undefined} */ (undefined),
      rawNext: /** @type {string | undefined} */ (undefined), diskMixedEol: freshMeta.mixedEol || hasMixedEol(text),
      ...planEdit(file.shown, text, args, eol),
    };
  }

  /** An edit's result, once it's made. */
  _edited(/** @type {any} */ file, /** @type {any} */ change, /** @type {string} */ text, /** @type {number} */ removed, /** @type {number} */ added,
    /** @type {number} */ start, /** @type {string} */ shiftNote, /** @type {{text: string, summary: string}} */ problems) {
    return { output: RESULTS.edited(file.shown, removed, added, lineOf(text, start)) + shiftNote + problems.text + (SIGNED.test(text) ? "\n" + RESULTS.signatureBroken : ""),
      summary: `Edited ${file.shown} · −${removed} +${added}` + problems.summary,
      change };
  }

  // ----------------------------------------------------------------- write_file --

  /** @param {any} args @param {any} chat @param {{group: string, more: boolean}} [hint] as editFile's */
  async writeFile(args, chat, hint, /** @type {any} */ ctx = {}) {
    const file = ctx.resolved || this.resolve(args.path);
    this.assertNotBuiltin(file);
    const content = String(args.content);
    let exists = false;
    try {
      const stat = await vscode.workspace.fs.stat(file.uri);
      if (stat.type & vscode.FileType.Directory) throw new ToolError(RESULTS.isFolder(file.shown));
      exists = true;
    } catch (error) {
      if (error instanceof ToolError) throw error;
      // Only a file that's surely not there is a new one: any other failure (a share that didn't answer) might be
      // hiding one, which would then be overwritten with no backup, and Undo would remove it.
      if (!notFoundError(error)) throw new ToolError(RESULTS.notWritable(file.shown));
    }
    let open = this.openTarget(file.full);
    const hadUnsaved = Boolean(open?.isDirty);
    // VS Code's copy made the disk's first (as an edit does): the backup, and the "unchanged" check, are of what's there.
    let diskBefore = open ? await freshen(open, file, ctx.signal) : undefined;
    // #5: a file that isn't open is read as its encoding says (UTF-16 included), so its backup is its text.
    const raw = exists && !open ? await readHandleBytesAsync(file.full) : null;
    if (raw) diskBefore = hashBytes(raw);
    const previous = exists ? (open ? open.getText() : decodeText(/** @type {Buffer} */ (raw))) : "";
    if (previous === null) throw new ToolError(RESULTS.notText(file.shown)); // a binary file: no text to keep for Undo
    if (exists && hash(previous) === hash(content)) return { unchanged: hash(previous), output: RESULTS.sameContent(file.shown), summary: `${file.shown} · unchanged` };
    const preBackupAnchor = await this._samplePreBackupAnchor(file, exists);
    const rules = await this.rulesFirstAsync(file, chat, ctx.signal, ctx); // as an edit's
    if (rules) return rules;
    // The default editor decoder can be lossy on a legacy single-byte file.
    // Retain an exact reversible backup and use the verified closed-file path.
    const legacy = raw && isWindows1252(raw) ? raw : null;
    const replacement = legacy ? encodedLike(legacy, previous, content) : null;
    if (legacy && (!encodeWindows1252(previous)?.equals(legacy) || !encodeWindows1252(content) || content.includes("\0"))) {
      throw new ToolError(RESULTS.legacyEncoding);
    }
    // Use VS Code's versioned text edit and save-conflict checks for closed files too.
    // Never let opening a file with the wrong encoding change the bytes we meant to replace.
    if (exists && !open && !legacy) {
      open = await vscode.workspace.openTextDocument(file.uri);
      if (!sameEditorPath(open.uri.fsPath, file.full)) throw new ToolError(TEXTS.targetChanged);
      if (open.isDirty) throw new ToolError(TEXTS.targetChanged);
      if (legacyEncodingOf(open) || hash(open.getText()) !== hash(previous)) {
        const freshDigest = await freshen(open, file, ctx.signal);
        if (freshDigest !== diskBefore || open.isDirty || hash(open.getText()) !== hash(previous)) {
          throw new ToolError(TEXTS.targetChanged);
        }
      }
    }
    if (open) keepsText(open, content);
    const backup = exists ? await this.backup(chat, file, previous) : "";
    // A new file had no problems before: every one it has is this change's.
    const before = this.baseline(file, hint, !exists);
    const madeFolder = exists ? "" : firstMissing(path.dirname(file.full), (this._root || this)._plainDirs);
    if (!exists && open) throw new ToolError(TEXTS.targetChanged);
    if (!exists && madeFolder) {
      const blocked = ctx.guard?.();
      if (blocked) return blocked;
      if (ctx.signal?.aborted) throw new ToolError(TEXTS.notRunStopped);
      try { await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(file.full))); }
      catch { throw new ToolError(RESULTS.notWritable(file.shown)); }
    }
    const change = { path: file.full, shown: file.shown, backup, created: !exists, madeFolder, after: "", afterCode: "" };
    const uncertain = await this.commitText(ctx, change, diskBefore, async (markMutating) => {
      if (legacy && replacement) {
        Object.assign(change, { windows1252: true, bytesAfter: hashBytes(replacement) });
        if (this.openTarget(file.full)) throw new ToolError(TEXTS.targetChanged);
        replaceClosedBytes(file.full, legacy, replacement, markMutating);
        return content;
      }
      if (open) {
        const current = open.getText();
        if (open.isClosed || hash(current) !== hash(previous)) throw new ToolError(TEXTS.targetChanged);
        const edit = new vscode.WorkspaceEdit();
        const next = toEol(content, open.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
        edit.replace(open.uri, new vscode.Range(open.positionAt(0), open.positionAt(current.length)), next);
        return applyAndSaveText(edit, file, open, current, next, diskBefore, change, ctx, () => this.openTarget(file.full), markMutating);
      }
      markMutating();
      fs.writeFileSync(file.full, content, { flag: "wx", encoding: "utf8" });
      return content;
    }, previous, file.real, file.leafNative, preBackupAnchor);
    if (uncertain) return uncertain;
    // If an instruction file was written or created, clear per-turn negative AGENTS.md cache immediately.
    const baseLower = path.basename(file.full).toLowerCase();
    if (ruleNames().some((n) => n.toLowerCase() === baseLower)) this._invalidateNegRules();
    // Wake language servers only for built-in code files or when an extension is actively reporting diagnostics.
    if (!exists && (CODE_FILE.test(file.full) || (this._diagnosed?.size || 0) > 0)) {
      await vscode.workspace.openTextDocument(file.uri).then(() => {}, () => {});
    }
    const lines = lineCount(content);
    const problems = await this.problemsAfter(file, before, hint, chat, String(args.path)).catch((error) => {
      if (!ctx.onChange) throw error;
      return null;
    });
    if (!problems) return { failed: true, change, output: TEXTS.diagnosticsFailed, summary: "Saved without diagnostics: " + file.shown };
    return { output: RESULTS.written(exists, file.shown, lines) + (hadUnsaved ? RESULTS.replacedUnsaved : "") + problems.text + (exists && SIGNED.test(previous) ? "\n" + RESULTS.signatureBroken : ""),
      summary: `${exists ? "Wrote" : "Created"} ${file.shown} · ${lines} lines` + problems.summary,
      change };
  }

  // ------------------------------------------------------------------- problems --

  async problems(/** @type {any} */ args) {
    /** @type {any[]} */
    let list;
    if (args.path) {
      const file = this.resolve(args.path);
      await this.mustBeFile(file);
      // VS Code only checks open files, and some language servers (TypeScript's among them) only ones in a tab.
      // A file that isn't in one is opened in a background tab, which takes neither the view nor the cursor,
      // checked, and closed again.
      const wasOpen = shownInEditor(file.full);
      const doc = await vscode.workspace.openTextDocument(file.uri).then((d) => d, () => null);
      const reports = !!doc && this._diagnosed.has(doc.languageId);
      const waiting = this.diagnosticsFor(file, wasOpen ? this.waits.problems : reports ? this.waits.cold : this.waits.unknown);
      const bg = wasOpen || !doc ? null : await openInBackground(file);
      const tab = bg?.opened ?? false;
      const heard = await waiting;
      list = [[file.uri, vscode.languages.getDiagnostics(file.uri)]];
      if (bg?.opened) {
        const touched = bg.touched();
        const canForce = bg.autoActivated && !touched && !this.dirty(file.full);
        bg.dispose();
        if (!touched) await closeTab(file, canForce, bg.tab);
      }
      // A clean file reports nothing (VS Code says nothing when an empty list stays empty), so silence is
      // "no problems" only where this kind of file does get checked.
      if (!wasOpen && !heard && !list[0][1].length) {
        if (!tab) return { observed: { path: file.shown, incomplete: true }, output: RESULTS.notChecked(file.shown), summary: `Problems · ${file.shown} not checked` };
        if (!this._diagnosed.has(doc.languageId)) return { observed: { path: file.shown, incomplete: true }, output: RESULTS.notReported(file.shown), summary: `Problems · ${file.shown} maybe not checked` };
      }
    } else {
      // The workspace's files and this chat's scratch folder's: an open tab elsewhere isn't the model's to see. One
      // outside them as written is dropped before anything is looked up (a share's least of all). Each folder's real
      // path, and the links on the way to its files, are looked up once for the lot, and kept for this call only.
      const near = [...this.roots(), ...(this.scratchDir ? [this.scratchDir] : [])];
      /** @type {Map<string, string>} */
      const reals = new Map();
      /** @type {Map<string, any>} */
      const walks = new Map();
      const mine = (/** @type {string} */ full) => {
        if (!near.some((folder) => within(full, folder))) return false;
        try { const file = this.resolve(full, reals, walks); return !file.builtin && (file.inside || this.inScratch(file.full)); } catch { return false; }
      };
      list = vscode.languages.getDiagnostics().filter(([uri]) => uri?.scheme === "file" && mine(uri.fsPath));
    }
    /** @type {{severity: number, line: string}[]} */
    const items = [];
    for (const [uri, diagnostics] of /** @type {any[]} */ (list)) {
      for (const d of diagnostics) {
        if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
        items.push({
          severity: d.severity,
          line: `${this.shown(uri.fsPath)}:${d.range.start.line + 1}:${d.range.start.character + 1} ` +
            `${d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning"}: ${d.message.split("\n")[0]}` + (d.source ? ` (${d.source})` : ""),
        });
      }
    }
    items.sort((a, b) => a.severity - b.severity);
    const errors = items.filter((item) => item.severity === vscode.DiagnosticSeverity.Error).length;
    if (!items.length) return { output: RESULTS.noProblems(args.path || ""), summary: "Problems · none" };
    const shown = items.slice(0, 100).map((item) => item.line);
    return { observed: { clipped: items.length > 100 }, output: shown.join("\n") + (items.length > 100 ? "\n\n" + RESULTS.moreProblems(items.length - 100) : ""),
      summary: `Problems · ${errors} error${errors === 1 ? "" : "s"}, ${items.length - errors} warning${items.length - errors === 1 ? "" : "s"}` };
  }

  /**
   * Prepare a diagnostics listener BEFORE loading/opening a document or tab, then start its timeout clock AFTER
   * load/open succeeds so startup/IO latency never eats the wait budget. Calling `abort()` overrides any earlier
   * event and resolves `false` immediately without recording timing stats.
   * @param {any} file @param {number} ms @param {string} [language]
   * @returns {{promise: Promise<boolean>, start: (lang?: string) => void, abort: () => void}}
   */
  watchDiagnostics(file, ms, language = "") {
    let heard = false, started = 0, after = 0, settled = false, timerStarted = false, aborted = false;
    let activeLang = language;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer, pause;
    /** @type {(value: boolean) => void} */
    let finish = () => {};
    let listener = { dispose() {} };
    const done = (isAbort = false) => {
      if (settled) return;
      settled = true;
      if (isAbort) aborted = true;
      clearTimeout(timer);
      clearTimeout(pause);
      listener.dispose();
      if (activeLang && !aborted && timerStarted) this.timedDiagnostics(activeLang, heard ? after : -1, ms);
      finish(aborted ? false : heard);
    };
    const promise = new Promise((resolve) => { finish = resolve; });
    listener = vscode.languages.onDidChangeDiagnostics((event) => {
      if (!heard && event.uris.some((uri) => uri.fsPath.toLowerCase() === file.full.toLowerCase())) {
        heard = true;
        after = started ? Date.now() - started : 0;
        if (timerStarted) pause = setTimeout(() => done(false), this.waits.settle);
      }
    });
    return {
      promise,
      start: (lang) => {
        if (lang) activeLang = lang;
        if (settled || timerStarted) return;
        timerStarted = true;
        started = Date.now();
        if (heard) {
          pause = setTimeout(() => done(false), this.waits.settle);
        } else {
          timer = setTimeout(() => done(false), ms);
        }
      },
      abort: () => {
        aborted = true;
        done(true);
      },
    };
  }

  /**
   * Wait until this file's diagnostics change (and a moment more), or `ms` pass.
   * @param {any} file @param {number} ms @param {string} [language] @param {AbortSignal} [signal] @returns {Promise<boolean>} whether they changed
   */
  diagnosticsFor(file, ms, language = "", signal = undefined) {
    if (signal?.aborted) return Promise.resolve(false);
    const watcher = this.watchDiagnostics(file, ms, language);
    const onAbort = () => watcher.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    watcher.start(language);
    return watcher.promise.finally(() => signal?.removeEventListener("abort", onAbort));
  }

  /** One problems check after a save, for Copy diagnostics: its first change after `after` ms, or (-1) none in `ms`.
   * @param {string} language @param {number} after @param {number} ms */
  timedDiagnostics(language, after, ms) {
    const times = this._diagnosticTimes;
    const t = times.get(language) ?? { checks: 0, timeouts: 0, waitedMs: 0, heard: 0, totalMs: 0, maxMs: 0 };
    if (!times.has(language) && times.size >= 50) return;
    t.checks++;
    if (after < 0) { t.timeouts++; t.waitedMs += ms; } else { t.heard++; t.totalMs += after; t.maxMs = Math.max(t.maxMs, after); }
    times.set(language, t);
  }

  /** Per language, the problems checks after a save: counts and milliseconds, no names of files. */
  diagnosticsTimes() {
    const rows = [...this._diagnosticTimes].sort(([a], [b]) => a.localeCompare(b)).map(([language, t]) =>
      `${language} ${t.checks} check${t.checks === 1 ? "" : "s"}, ${t.timeouts} to the full wait (${t.waitedMs} ms)`
      + (t.heard ? `, first change after ${Math.round(t.totalMs / t.heard)} ms on average, ${t.maxMs} ms at most` : ""));
    return rows.length ? rows.join("; ") : "none yet";
  }

  /**
   * The problems checks still waiting from this reply (its later edit to the file failed or didn't run).
   * @param {string} group @returns {Promise<{path: string, text: string, summary: string}[]>}
   */
  async settleEdits(group) {
    const waiting = [...this._pendingProblems].filter(([, pending]) => pending.group === group);
    for (const [key] of waiting) this._pendingProblems.delete(key);
    const found = await this.checkChanged(waiting.map(([, pending]) => pending));
    return found.map((problems, index) => ({ path: waiting[index][1].given, ...problems })).filter((problems) => problems.text);
  }

  /**
   * A file's problems before a change, to tell the change's own errors from older ones: taken before the reply's
   * first change to it (a later change in the same reply keeps that). `checked` says whether they're worth comparing
   * with: the file was in a tab (where language servers check it), had problems reported, or is new.
   * @param {any} file @param {{group: string, more: boolean}} [hint] @param {boolean} [created] a new file
   * @returns {{keys: Map<string, number>, checked: boolean}}
   */
  baseline(file, hint, created = false) {
    const waiting = hint && this._pendingProblems.get(file.full.toLowerCase());
    if (waiting && waiting.group === hint.group) return waiting.before;
    if (created) return { keys: new Map(), checked: true };
    const keys = problemKeys(file.uri);
    return { keys, checked: keys.size > 0 || shownInEditor(file.full) };
  }

  /**
   * After a change: its problems check now, or, when the reply changes more files (hint.more), kept for settleEdits,
   * which checks them all together at the end. @param {any} file @param {{keys: Map<string, number>, checked: boolean}} before
   * @param {{group: string, more: boolean} | undefined} hint @param {any} chat @param {string} given the path as the model gave it
   * @returns {Promise<{text: string, summary: string}>}
   */
  async problemsAfter(file, before, hint, chat, given) {
    const key = file.full.toLowerCase();
    const pending = { group: hint?.group ?? "", before, file, given, task: taskOf(chat) };
    if (hint?.more) { this._pendingProblems.set(key, pending); return { text: "", summary: "" }; }
    this._pendingProblems.delete(key);
    return (await this.checkChanged([pending]))[0];
  }

  /**
   * Changed files' errors, checked all at once (each waits on its own language server). VS Code checks only open
   * files, and some language servers (TypeScript's) only those in a tab: a changed file that isn't in one is opened
   * in a background tab as problems does, up to MAX_CHECK_TABS at a time, and closed again whatever happens.
   * @param {{file: any, before: {keys: Map<string, number>, checked: boolean}, task: string}[]} entries
   * @returns {Promise<{text: string, summary: string}[]>}
   */
  async checkChanged(entries) {
    let tabs = 0;
    const bgSet = (this._root || this)._bgClosedMixed;
    const plans = entries.map((entry) => {
      const fileKey = entry.file.full.toLowerCase();
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath.toLowerCase() === fileKey);
      const isCode = CODE_FILE.test(entry.file.full);
      const language = doc?.languageId || (isCode ? codeLanguageOf(entry.file.full) : "");
      const reports = this._diagnosed.has(language);
      const isExtOnly = !isCode && NEEDS_EXTENSION.test(entry.file.full);
      const wasOpen = shownInEditor(entry.file.full);
      if (wasOpen) bgSet?.delete(fileKey);
      const wasBgClosed = !wasOpen && !!bgSet?.has(fileKey);
      // Only open a background tab for built-in VS Code code languages (CODE_FILE — including closed mixed-EOL code files
      // edited directly on disk) or languages whose extension has actively reported diagnostics; never stall 2–4 s opening
      // closed .ps1/extension files when silent.
      const checkable = (!!doc && language !== "plaintext" && (reports || isCode)) || (!doc && isCode);
      const tab = checkable && !wasOpen && tabs < MAX_CHECK_TABS;
      if (tab) tabs++;
      // Files past MAX_CHECK_TABS or silent closed extension-backed files skip waiting (and never falsely claim "No new problems.").
      const overflow = (checkable && !wasOpen && !tab) || (isExtOnly && !wasOpen && !reports);
      const { cold, edit, short } = this.waits;
      // Built-in CODE_FILEs (.ts/.js/etc.) get full cold startup wait when opened in a background tab so a cold
      // language server can boot (resolving immediately once diagnostics arrive); silent closed .ps1 stays overflow=true (0 ms).
      const tabWait = isCode ? cold : Math.min(cold, 600);
      const openWait = reports ? (isCode ? edit : Math.min(edit, 600)) : short;
      const ms = overflow ? 0 : tab ? tabWait : openWait;
      return { ...entry, doc, language, isCode, tab, bgClosed: (!doc || wasBgClosed) && isCode, checked: wasOpen, ms, aborted: false, reloadedAfterOpen: false };
    });
    // Attach listeners first so early events during document/tab load aren't missed, but start background-tab
    // wait timers only AFTER openTextDocument + openInBackground finish.
    const watchers = plans.map((plan) => {
      if (plan.ms <= 0) return null;
      const w = this.watchDiagnostics(plan.file, plan.ms, plan.language);
      if (!plan.tab) w.start(plan.language);
      return w;
    });
    /** @type {{file: any, bgClosed: boolean, bg: {opened: boolean, tab: vscode.Tab | null, autoActivated: boolean, touched: () => boolean, dispose: () => void}}[]} */
    const opened = [];
    /** @type {Set<string>} */
    const bgLoaded = new Set();
    try {
      for (let i = 0; i < plans.length; i++) {
        const plan = plans[i];
        const watcher = watchers[i];
        if (!plan.tab) continue;
        // Ensure an actual TextDocument is loaded (vscode.open with background:true creates a lazy tab without
        // loading the document when the file was edited directly on disk as closed mixed-EOL bytes).
        let loadedDoc = plan.doc;
        if (!loadedDoc || loadedDoc.isClosed) {
          try { loadedDoc = await vscode.workspace.openTextDocument(plan.file.uri); }
          catch { loadedDoc = undefined; }
        }
        if (!loadedDoc || loadedDoc.isClosed || !sameEditorPath(loadedDoc.uri.fsPath, plan.file.full)) {
          plan.aborted = true;
          watcher?.abort();
          continue;
        }
        if (plan.bgClosed) bgLoaded.add(plan.file.full.toLowerCase());
        plan.language = loadedDoc.languageId || plan.language;
        const bg = await openInBackground(plan.file);
        if (bg.opened) {
          opened.push({ file: plan.file, bgClosed: plan.bgClosed, bg });
          let current = true;
          if (plan.bgClosed && typeof loadedDoc.getText === "function") {
            let diskText = null;
            try { diskText = decodeText(await readHandleBytesAsync(plan.file.full)); } catch { diskText = null; }
            if (diskText === null) {
              current = false;
            } else {
              const want = hash(diskText);
              let docNow = loadedDoc;
              let waited = 0;
              while (!docNow.isClosed && hash(docNow.getText()) !== want && waited < 500) {
                await new Promise((r) => setTimeout(r, 25));
                waited += 25;
                docNow = this.openTarget(plan.file.full) || docNow;
              }
              current = !docNow.isClosed && hash(docNow.getText()) === want;
              if (current && waited > 0) plan.reloadedAfterOpen = true;
            }
          }
          if (current) {
            plan.checked = true;
            watcher?.start(plan.language);
          } else {
            plan.aborted = true;
            plan.checked = false;
            watcher?.abort();
          }
        } else {
          plan.aborted = true;
          watcher?.abort();
        }
      }
      const changed = await Promise.all(watchers.map((w) => w ? w.promise : Promise.resolve(false)));
      // If a lingering background doc reloaded from disk after the tab opened, wait once for post-reload diagnostics.
      for (let i = 0; i < plans.length; i++) {
        if (plans[i].aborted) {
          changed[i] = false;
          plans[i].checked = false;
          continue;
        }
        if (plans[i].reloadedAfterOpen && plans[i].checked) {
          const afterReload = await this.diagnosticsFor(plans[i].file, this.waits.edit, plans[i].language);
          changed[i] = changed[i] || afterReload;
        }
        // Never falsely claim "No new problems" for a cold background-opened tab when the language server has
        // never reported any diagnostic in this session and timed out silently.
        if (plans[i].tab && !changed[i] && !this._diagnosed.has(plans[i].language)) {
          plans[i].checked = false;
        }
      }
      // Read before the tabs close (a closed file's problems may be cleared).
      return plans.map((plan, index) => this.errorsAfter(plan, plan.aborted ? false : changed[index]));
    } finally {
      for (const w of watchers) w?.abort();
      const bgSet = (this._root || this)._bgClosedMixed;
      // Snapshot user-touch state and dispose listeners before closing tabs so closing one tab doesn't trigger
      // active-editor events for another. Close inactive tabs before any auto-activated tab.
      const toClose = opened.map((item) => {
        const touched = item.bg.touched();
        const force = item.bg.autoActivated && !touched && !this.dirty(item.file.full);
        item.bg.dispose();
        return { file: item.file, bgClosed: item.bgClosed, tab: item.bg.tab, touched, force };
      });
      toClose.sort((a, b) => Number(a.force) - Number(b.force));
      for (const item of toClose) {
        if (!item.touched) await closeTab(item.file, item.force, item.tab);
        if (item.bgClosed) bgLoaded.add(item.file.full.toLowerCase());
      }
      if (bgSet) {
        for (const key of bgLoaded) {
          if (!shownInEditor(key)) {
            if (bgSet.size > 200) bgSet.clear();
            bgSet.add(key);
          }
        }
      }
    }
  }

  /**
   * A changed file's errors the change brought (all of them, said so, when it wasn't checked before); or, where
   * nothing has ever reported problems in its kind of file, that it wasn't checked, so silence isn't read as none.
   * @param {{file: any, before: {keys: Map<string, number>, checked: boolean}, task: string, language: string, checked?: boolean, aborted?: boolean}} plan
   * @param {boolean} heard whether its problems changed during the check
   */
  errorsAfter(plan, heard) {
    if (plan.aborted) return { text: "", summary: "" };
    const { file, before } = plan;
    const remaining = new Map(before.keys);
    const fresh = [];
    for (const d of vscode.languages.getDiagnostics(file.uri)) {
      if (d.severity !== vscode.DiagnosticSeverity.Error) continue;
      const k = keyOf(d);
      const had = remaining.get(k) || 0;
      if (had > 0) { remaining.set(k, had - 1); continue; }
      fresh.push(d);
    }
    if (fresh.length) {
      const lines = fresh.slice(0, 10).map((d) => `- line ${d.range.start.line + 1}: ${d.message.split("\n")[0]}` + (d.source ? ` (${d.source})` : ""));
      const count = `${fresh.length}${before.checked ? " new" : ""} problem${fresh.length === 1 ? "" : "s"}`;
      return { text: (before.checked ? RESULTS.newProblems : RESULTS.problemsNow)(file.shown, lines, fresh.length - 10), summary: ` · ${count}` };
    }
    // Checked cleanly by VS Code's language support: confirm explicitly, scoped to the checked file only.
    // Built-in VS Code code languages (CODE_FILE) check open tabs even in clean workspaces before any error occurs.
    if (heard || (plan.checked && (this._diagnosed.has(plan.language) || CODE_FILE.test(file.full)))) {
      return { text: RESULTS.noNewProblems(file.shown), summary: "" };
    }
    // Code only an extension checks, in a kind nothing has reported on: once a task for each file.
    if (!NEEDS_EXTENSION.test(file.full)) return { text: "", summary: "" };
    const noted = `${plan.task}|${file.full.toLowerCase()}`;
    if (this._notChecked.has(noted)) return { text: "", summary: "" };
    if (this._notChecked.size > 1000) this._notChecked.clear();
    this._notChecked.add(noted);
    return { text: RESULTS.changeNotChecked(file.shown), summary: " · not checked for errors" };
  }

  // -------------------------------------------------------------- undo / review --

  /** Keep the file's text from before a change. @returns {Promise<string>} the backup's path */
  async backup(/** @type {any} */ chat, /** @type {any} */ file, /** @type {string} */ text) {
    return this.backupBytes(chat, file, Buffer.from(text, "utf8"));
  }

  /** Keep the file's exact raw bytes from before a change (preserves BOM, encoding, and mixed EOLs). @returns {Promise<string>} */
  async backupBytes(/** @type {any} */ chat, /** @type {any} */ file, /** @type {Buffer} */ data) {
    const folder = path.join(this.backupsRoot(), chat.backupChatId || chat.id);
    this.pruneSoon();
    fs.mkdirSync(folder, { recursive: true });
    // Made only if no file has that name ("wx"): two files of the same name never share one backup.
    for (;;) {
      const target = backupPath(folder, file.full);
      try { fs.writeFileSync(target, data, { flag: "wx" }); return target; }
      catch (error) { if (/** @type {any} */ (error).code !== "EEXIST") throw error; }
    }
  }

  // ------------------------------------------------------------------ move_item --

  /** Move, rename or copy a file or folder; never overwrites. Undo moves it back, or removes the copy. */
  async moveItem(/** @type {any} */ args, /** @type {any} */ chat, /** @type {any} */ ctx = {}) {
    const source = this.resolve(args.from);
    this.assertNotBuiltin(source);
    const root = this.root();
    let stat;
    try { stat = fs.statSync(source.full); } catch { throw new ToolError(RESULTS.missing(source.shown), await this.nearby(source)); }
    if (this.roots().some((folder) => path.resolve(source.full).toLowerCase() === path.resolve(folder).toLowerCase())
      || (this.scratchDir && path.resolve(source.full).toLowerCase() === path.resolve(this.scratchDir).toLowerCase())
      || path.parse(source.full).root === source.full) {
      throw new ToolError(RESULTS.moveRoot);
    }
    if (this.linkEntry(source.full)) throw new ToolError(RESULTS.moveLink);
    const given = String(args.to ?? "").trim();
    let target = this.resolve(given);
    this.assertNotBuiltin(target);
    let into = /[\\/]$/.test(given);
    try { if (fs.statSync(target.full).isDirectory()) into = true; } catch { /* a new path */ }
    if (into) target = this.resolve(path.join(target.full, path.basename(source.full)));
    this.assertNotBuiltin(target);
    if (path.resolve(target.full).toLowerCase() === path.resolve(source.full).toLowerCase()) throw new ToolError(RESULTS.moveSame);
    const folder = stat.isDirectory();
    if (folder && within(target.full, source.full)) throw new ToolError(RESULTS.moveIntoItself);
    if (fs.existsSync(target.full)) throw new ToolError(RESULTS.moveExists(target.shown));
    // The file on disk is what moves: an editor's unsaved changes would be left behind.
    const dirty = this.editors(source.full, true)[0];
    if (dirty) throw new ToolError(RESULTS.moveUnsaved(this.shown(dirty.uri.fsPath)));
    // Where it lands may have rules of its own (names, layout): as an edit's, given first.
    const rules = await this.rulesFirstAsync(target, chat, ctx.signal);
    if (rules) return rules;
    const copy = !!args.copy;
    const targets = [realPath(target.full), ...(!copy ? [realPath(source.full)] : [])];
    const beforeMove = this.targetStamp([source.full, target.full], false, true);
    const madeFolder = firstMissing(path.dirname(target.full));
    const beforeCreate = ctx.guard?.();
    if (beforeCreate) return beforeCreate;
    if (ctx.signal?.aborted) throw new ToolError(TEXTS.notRunStopped);
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.full)));
    // Plain file operations, not a rename with import updates: those could change other files Undo doesn't know about.
    const blocked = ctx.guard?.();
    if (blocked) return blocked;
    if (ctx.signal?.aborted || this.linkEntry(source.full) || this.dirty(source.full) || this.dirty(target.full)
      || this.targetStamp([source.full, target.full], false, true) !== beforeMove) throw new ToolError(TEXTS.targetChanged);
    try {
      if (copy) await vscode.workspace.fs.copy(source.uri, target.uri, { overwrite: false });
      else await vscode.workspace.fs.rename(source.uri, target.uri, { overwrite: false });
    } catch (error) {
      this._invalidatePathCaches();
      this._invalidateNegRules();
      // A rejected copy with an existing destination may belong to another writer.
      // Never manufacture an Undo that could remove their file.
      if (!copy && !fs.existsSync(source.full) && fs.existsSync(target.full)) {
        const change = { path: target.full, shown: target.shown, from: source.full, fromShown: source.shown,
          moved: true, folder, madeFolder, targets, uncertain: true };
        await ctx.onChange?.(change);
        return { change, failed: true, output: TEXTS.recovered, summary: "Check move: " + target.shown };
      }
      throw error;
    }
    this._invalidatePathCaches();
    this._invalidateNegRules();
    const change = { path: target.full, shown: target.shown, from: source.full, fromShown: source.shown, moved: !copy, copied: copy, folder, targets,
        madeFolder, stamp: folder ? (copy ? treeStamp(target.full) : "") : stampOf(target.full) };
    await ctx.onChange?.(change);
    const files = folder ? measure(target.full).files : null;
    // A move breaks whatever used the old path: show the model those lines now, so it fixes them
    // (in live tests a note alone was ignored three times in four).
    // Match full filename (or path-qualified module stem), never bare generic stems; for external/scratch paths,
    // search only the renamed file's own parent directory (bounded) and never spray unrelated workspace projects.
    let mentions = "";
    if (!copy) {
      const baseName = path.basename(source.full);
      const pattern = moveMentionRegex(baseName, folder);
      if (source.inside && root && pattern) {
        const base = this.base();
        const searchRoot = within(source.full, base) ? base : (this.rootOf(source.full) || base);
        const foundLines = await this.textLines(searchRoot, pattern, true).catch(() => []);
        const remap = searchRoot !== base && !/** @type {any} */ (foundLines).shownPaths;
        const allLines = foundLines
          .map((line) => {
            if (!remap) return line;
            const m = /^(.+?):(\d+:)/.exec(line);
            return m ? this.shown(path.join(searchRoot, m[1])) + ":" + m[2] + line.slice(m[0].length) : line;
          })
          .filter((line) => {
            const m = /^(.+?):\d+:/.exec(line);
            return !!m && !within(path.resolve(base, m[1]), target.full);
          });
        const lines = allLines.slice(0, MOVE_MENTIONS);
        if (lines.length) {
          const extra = allLines.length > MOVE_MENTIONS ? "\n" + RESULTS.moreProblems(allLines.length - MOVE_MENTIONS) : "";
          mentions = "\n\n" + RESULTS.moveMentions(baseName, lines) + extra;
        }
      } else if (!source.inside && pattern) {
        const extScan = await this.siblingMentions(path.dirname(source.full), pattern, [source.full, target.full]);
        if (!extScan.checked) {
          mentions = RESULTS.moveUnchecked;
        } else if (extScan.lines.length) {
          const lines = extScan.lines.slice(0, MOVE_MENTIONS);
          const extra = extScan.lines.length > MOVE_MENTIONS ? "\n" + RESULTS.moreProblems(extScan.lines.length - MOVE_MENTIONS) : "";
          mentions = "\n\n" + RESULTS.moveMentions(baseName, lines) + extra;
        }
      }
    }
    return { output: RESULTS.moved(copy, source.shown, target.shown, files) + mentions,
      summary: `${copy ? "Copied" : "Moved"} ${source.shown} → ${target.shown}` + (folder ? ` · ${files} file${files === 1 ? "" : "s"}` : ""),
      change };
  }

  // ---------------------------------------------------------------- remove_item --

  async removeItem(/** @type {any} */ args, /** @type {any} */ chat, /** @type {any} */ ctx = {}) {
    const target = this.resolve(args.path);
    this.assertNotBuiltin(target);
    const root = this.root();
    let stat;
    try { stat = fs.statSync(target.full); } catch { throw new ToolError(RESULTS.missing(target.shown), await this.nearby(target)); }
    if (this.roots().some((folder) => path.resolve(target.full).toLowerCase() === path.resolve(folder).toLowerCase())
      || (this.scratchDir && path.resolve(target.full).toLowerCase() === path.resolve(this.scratchDir).toLowerCase())
      || path.parse(target.full).root === target.full) {
      throw new ToolError(RESULTS.removeRoot);
    }
    const folder = stat.isDirectory();
    const { files, bytes } = folder ? measure(target.full) : { files: 1, bytes: stat.size };
    // A copy first, so Undo can put it back (the Recycle Bin isn't there on every drive).
    let backup = "";
    // Only a copy that fits under the storage limit: one over it would be pruned straight away, after the delete.
    const limit = Math.max(0.1, Number(solderSettings().get("storageLimitGB", 5)) || 5) * 1024 ** 3;
    if (bytes <= Math.min(MAX_REMOVE_BACKUP_BYTES, limit * 0.5) && files <= MAX_REMOVE_BACKUP_FILES) {
      const store = path.join(this.backupsRoot(), chat.backupChatId || chat.id);
      this.pruneSoon();
      fs.mkdirSync(store, { recursive: true });
      do backup = backupPath(store, target.full); while (fs.existsSync(backup));
      fs.cpSync(target.full, backup, { recursive: true, errorOnExist: true, force: false });
    }
    const blocked = ctx.guard?.();
    if (blocked) return blocked;
    const change = { path: target.full, shown: target.shown, backup, removed: true, folder, targets: [realPath(target.full)] };
    const stamp = () => this.targetStamp([target.full], true, true);
    const before = stamp();
    const partial = () => !fs.existsSync(target.full) || before.includes("tree-truncated:") || stamp() !== before;
    const recordFailure = async () => {
      Object.assign(change, { uncertain: true });
      await ctx.onChange?.(change);
      return { failed: true, change, output: TEXTS.recovered, summary: "Check removal: " + target.shown };
    };
    try {
      await vscode.workspace.fs.delete(target.uri, { recursive: true, useTrash: true });
    } catch {
      this._invalidatePathCaches();
      this._invalidateNegRules();
      // A recursive delete can fail after removing some children. A surviving
      // root alone never authorizes a second, permanent attempt.
      if (partial()) return recordFailure();
      if (!backup) throw new ToolError(RESULTS.removeNoTrash(target.shown));
      const retryBlocked = ctx.guard?.();
      if (retryBlocked) return retryBlocked;
      try { await vscode.workspace.fs.delete(target.uri, { recursive: true, useTrash: false }); }
      catch (error) {
        this._invalidatePathCaches();
        this._invalidateNegRules();
        if (partial()) return recordFailure();
        throw error;
      }
    }
    this._invalidatePathCaches();
    this._invalidateNegRules();
    await ctx.onChange?.(change);
    return { output: RESULTS.removed(target.shown, folder ? files : null), summary: `Removed ${target.shown}` + (folder ? ` · ${files} file${files === 1 ? "" : "s"}` : ""),
      change };
  }

  /**
   * Whether undoing this step would overwrite work done since: "" when it matches the step's state, "signed" when
   * only an Authenticode signature block changed, "exists" when restoring a move/removal would overwrite something
   * now at the target path, or "changed" when the file or folder changed (or went missing) since.
   * @param {any} change @returns {"" | "signed" | "changed" | "exists"}
   */
  undoStatus(change) {
    if (!change) return "";
    if (change.uncertain || this.redirected(change) || this.dirty(change.path)) return "changed";
    if (change.moved && !change.copied) {
      return fs.existsSync(change.from) ? "exists" : "";
    }
    if (change.removed) {
      return fs.existsSync(change.path) ? "exists" : "";
    }
    if (change.windows1252 || (change.mixedEol && change.bytesAfter)) {
      try { return hashBytes(fs.readFileSync(change.path)) === change.bytesAfter ? "" : "changed"; }
      catch { return "changed"; }
    }
    if (change.after) {
      const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath.toLowerCase() === change.path.toLowerCase());
      /** @type {string | null} */
      let now = null;
      let missing = false;
      if (open?.isDirty) {
        now = open.getText();
      } else {
        try {
          now = decodeText(fs.readFileSync(change.path));
        } catch (error) {
          if (/** @type {any} */ (error)?.code === "ENOENT") missing = true;
          now = null;
        }
        if (now === null && missing && open) now = open.getText();
      }
      if (now === null) return change.created && missing ? "" : "changed";
      if (hash(now) === change.after) return open?.isDirty ? "changed" : "";
      if (SIGNED.test(now) && change.afterCode && hash(stripSignatureBlock(now)) === change.afterCode) return "signed";
      return "changed";
    }
    if (change.copied && change.folder) {
      if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === "file" && within(d.uri.fsPath, change.path))) return "changed";
      if (!change.stamp || !fs.existsSync(change.path)) return "";
      if (String(change.stamp).startsWith("tree-truncated:")) return "changed";
      const cur = treeStamp(change.path);
      return cur.startsWith("tree-truncated:") || cur !== change.stamp ? "changed" : "";
    }
    if (change.copied) {
      if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === "file" && d.uri.fsPath.toLowerCase() === change.path.toLowerCase())) return "changed";
    }
    if (!change.stamp || !fs.existsSync(change.path)) return "";
    // Files > 5 MiB only record size (`s:...`): require explicit confirmation rather than assuming unchanged content.
    if (String(change.stamp).startsWith("s:")) return "changed";
    const cur = stampOf(change.path);
    return cur.startsWith("s:") || cur !== change.stamp ? "changed" : "";
  }

  /**
   * Put a changed file back as it was before the step (or remove one the step created).
   * Without `force: true`, refuses if the file has changed since the step so later work isn't lost silently.
   * @param {any} change @param {{force?: boolean, confirmed?: string, retry?: TrashFailed, permanent?: boolean}} [options]
   */
  async undo(change, { force = false, confirmed, retry, permanent = false } = {}) {
    if (change.removed && change.uncertain && fs.existsSync(change.path)) {
      const note = change.backup && fs.existsSync(change.backup) ? " Recover missing items from the backup using Review." : " No backup is available.";
      throw new Error("Removal was interrupted. Existing items were left in place." + note);
    }
    if (this.redirected(change)) throw new Error("The path now points somewhere else. Check the original target before undoing.");
    const approved = change.moved ? collisionStamp(change.from) : "";
    const stamp = confirmed ?? this.undoStamp(change, approved);
    const verify = (collision = "") => {
      if (this.redirected(change) || stamp !== this.undoStamp(change, collision)) throw new Error(change.shown + " changed while waiting for Undo. Check it again.");
    };
    verify(approved);
    const uri = vscode.Uri.file(change.path);
    const status = this.undoStatus(change);
    if (!force && (status === "changed" || status === "signed")) {
      throw new Error(`${change.shown} has changed since that step, so undoing it would lose those changes. Use Review to compare, and change it by hand.`);
    }
    if (change.moved) {
      if (!fs.existsSync(change.path)) {
        throw new Error(`${change.shown} is no longer there, so it can't be moved back to ${change.fromShown}.`);
      }
      // A confirmed collision is staged deliberately. Keep the source and
      // destination bound to their original parents across both provider waits.
      const source = realPath(change.path), dest = realPath(change.from);
      const sourceStamp = this.targetStamp([source], true, true);
      let staged = "", stagedStamp = "";
      const stagedIntact = () => staged && approved && realPath(staged) === staged && !this.dirty(staged)
        && (!stagedStamp || this.targetStamp([staged], true, true) === stagedStamp)
        && collisionStamp(staged) === approved;
      // Only the local Undo UI receives this error. No recovery path is added
      // to chat notes or sent with the next model request.
      const retained = () => {
        const shown = this.shown(staged);
        const where = path.isAbsolute(shown) ? path.basename(staged) + " in the original folder" : shown;
        return new Error("The files changed while waiting for Undo. Check the displaced item at " + where + " before continuing.");
      };
      const verifyMove = () => {
        if (!sameTargetPath(realPath(change.path), source, change.path) || !sameTargetPath(realPath(change.from), dest, change.from) || this.redirected(change)
          || this.targetStamp([source], true, true) !== sourceStamp || !vacant(dest) || this.dirty(dest)
          || (staged && !stagedIntact())) {
          throw new Error(change.shown + " changed while waiting for Undo. Check it again.");
        }
      };
      try {
        if (fs.existsSync(dest)) {
          if (!force) throw new Error("Something is already at " + change.fromShown + ". Move it first.");
          if (!approved || this.dirty(dest)) throw new Error("Cannot verify the item in the way of this move. Move it aside before undoing.");
          staged = dest + ".solder-undo-" + crypto.randomBytes(6).toString("hex");
          await vscode.workspace.fs.rename(vscode.Uri.file(dest), vscode.Uri.file(staged), { overwrite: false });
          // Rename changes the path and can change ctime. Check the original
          // identity and contents before trusting any post-rename metadata.
          verifyMove();
          stagedStamp = this.targetStamp([staged], true, true);
        }
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(dest)));
        verifyMove();
        await vscode.workspace.fs.rename(vscode.Uri.file(source), vscode.Uri.file(dest), { overwrite: false });
      } catch (error) {
        if (stagedIntact() && vacant(dest) && !this.dirty(dest) && realPath(dest) === dest) {
          await vscode.workspace.fs.rename(vscode.Uri.file(staged), vscode.Uri.file(dest), { overwrite: false }).catch(() => {});
        }
        if (staged && !vacant(staged)) throw retained();
        throw error;
      }
      if (staged) {
        if (!stagedIntact()) throw retained();
        try { await vscode.workspace.fs.delete(vscode.Uri.file(staged), { recursive: true, useTrash: true }); }
        catch { throw retained(); }
      }
      removeEmpty(path.dirname(change.path), change.madeFolder);
      return;
    }
    if (change.copied || change.created) {
      // existsSync also returns false on access errors. Only a confirmed
      // absence counts as already gone. Never infer success from rejection.
      if (!vacant(change.path)) {
        if (retry || permanent) {
          if (!(retry instanceof TrashFailed) || retry.confirmed !== stamp || this.dirty(change.path)
            || (permanent && !retry.identity) || (retry.identity && collisionStamp(change.path) !== retry.identity)) {
            throw new Error("Cannot verify " + change.shown + " for Undo. Check it again.");
          }
          verify();
        }
        try {
          await vscode.workspace.fs.delete(uri, { ...(change.copied ? { recursive: true } : {}), useTrash: !permanent });
        } catch (error) {
          if (permanent || retry) throw error;
          verify();
          if (this.dirty(change.path)) throw error;
          fs.lstatSync(change.path); // still present and accessible
          throw new TrashFailed(stamp, force, collisionStamp(change.path));
        }
      } else if (retry || permanent) {
        throw new Error(change.shown + " disappeared while waiting for Undo. Check it again.");
      }
      removeEmpty(path.dirname(change.path), change.madeFolder);
      return;
    }
    if (change.removed) {
      if (!change.backup) throw new Error("There's no copy to put back (it was too big to keep).");
      if (!fs.existsSync(change.backup)) throw new Error(BACKUP_GONE);
      if (fs.existsSync(change.path)) {
        if (!force) throw new Error(`Something is already at ${change.shown}; move it first.`);
        await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: true });
      }
      fs.mkdirSync(path.dirname(change.path), { recursive: true });
      fs.cpSync(change.backup, change.path, { recursive: true, force: false, errorOnExist: true });
      return;
    }
    if (!fs.existsSync(change.backup)) throw new Error(BACKUP_GONE);
    if (change.mixedEol) {
      const open = this.openTarget(change.path);
      if (open?.isDirty) throw new Error("Save or revert unsaved changes in the editor before restoring this file.");
      const restored = change.rawBackup
        ? fs.readFileSync(change.backup)
        : (fs.existsSync(change.path) ? encodedLike(fs.readFileSync(change.path), null, fs.readFileSync(change.backup, "utf8")) : fs.readFileSync(change.backup));
      if (fs.existsSync(change.path)) {
        const current = fs.readFileSync(change.path);
        if (!force && change.bytesAfter && hashBytes(current) !== change.bytesAfter) throw new ToolError(TEXTS.targetChanged);
        verify();
        replaceClosedBytes(change.path, current, restored);
      } else {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(change.path)));
        verify();
        fs.writeFileSync(change.path, restored, { flag: "wx" });
      }
      return;
    }
    const text = fs.readFileSync(change.backup, "utf8");
    if (change.windows1252) {
      const restored = encodeWindows1252(text);
      if (!restored || this.openTarget(change.path)) throw new Error("Close the legacy file in the editor before restoring its original bytes.");
      if (fs.existsSync(change.path)) {
        const current = fs.readFileSync(change.path);
        if (!force && hashBytes(current) !== change.bytesAfter) throw new ToolError(TEXTS.targetChanged);
        verify();
        replaceClosedBytes(change.path, current, restored);
      } else {
        verify();
        fs.writeFileSync(change.path, restored, { flag: "wx" });
      }
      return;
    }
    if (!fs.existsSync(change.path)) {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(change.path)));
      verify();
      fs.writeFileSync(change.path, text, { flag: "wx" });
      return;
    }
    const already = this.openTarget(change.path);
    const document = await vscode.workspace.openTextDocument(already?.uri || uri);
    if (!sameEditorPath(document.uri.fsPath, change.path)) throw new ToolError(TEXTS.targetChanged);
    const file = { full: change.path, shown: change.shown,
      ...(this.location ? { scopeCurrent: this.location.current } : {}) };
    const diskBefore = await freshen(document, file);
    verify();
    const now = document.getText();
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(now.length)), text);
    await applyAndSaveText(edit, file, document, now, text, diskBefore, null, {}, () => this.openTarget(change.path));
  }

  /** Where every chat's backups live (one folder per chat). */
  backupsRoot() {
    return path.join(this.context.globalStorageUri.fsPath, "backups");
  }

  /** A different window can still be writing the deleted chat. Its changes
   * (and saved forks) share this folder until normal size-based pruning.
   * @param {string} chatId */
  removeBackups(chatId) {
    if (!/^[\w-]+$/.test(chatId)) return;
    if (fs.existsSync(path.join(this.context.globalStorageUri.fsPath, "chats"))) {
      this.pruneSoon();
      return;
    }
    // Standalone tools without a shared chat store.
    fs.rmSync(path.join(this.backupsRoot(), chatId), { recursive: true, force: true });
  }

  /** Prune soon, but not on every backup: at most once a minute, after the step. */
  pruneSoon() {
    const now = Date.now();
    if (now - (this._pruned ?? 0) < 60_000) return;
    this._pruned = now;
    setTimeout(() => { try { this.pruneBackups(); } catch { /* best effort */ } }, 2000);
  }

  /**
   * Keep backups under the storage limit (solder.storageLimitGB, 5 GB by default; no time limit): past it, the
   * oldest go first, down to 90% of it. An Undo whose backup went says so.
   * @param {number} [limitBytes] the limit (from the setting when left out) @returns {{bytes: number, removed: number}}
   */
  pruneBackups(limitBytes) {
    const limit = limitBytes ?? Math.max(0.1, Number(solderSettings().get("storageLimitGB", 5)) || 5) * 1024 ** 3;
    const root = this.backupsRoot();
    /** @type {{full: string, bytes: number, time: number}[]} */
    const items = [];
    let chats = [];
    try { chats = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return { bytes: 0, removed: 0 }; }
    for (const chat of chats) {
      const folder = path.join(root, chat.name);
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        try {
          const stat = fs.statSync(full);
          items.push({ full, bytes: entry.isDirectory() ? measure(full).bytes : stat.size, time: stat.mtimeMs });
        } catch { /* gone */ }
      }
    }
    let bytes = items.reduce((sum, item) => sum + item.bytes, 0);
    let removed = 0;
    if (bytes > limit) {
      for (const item of items.sort((a, b) => a.time - b.time)) {
        if (bytes <= limit * 0.9) break;
        try { fs.rmSync(item.full, { recursive: true, force: true }); bytes -= item.bytes; removed++; } catch { /* in use */ }
      }
    }
    return { bytes, removed };
  }

  /** VS Code's diff: before the step ↔ the file now. */
  async review(/** @type {any} */ change) {
    if (change.removed && change.uncertain && change.backup) {
      if (!fs.existsSync(change.backup)) throw new Error(BACKUP_GONE);
      await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(change.backup));
      return;
    }
    const now = vscode.Uri.file(change.path);
    const before = change.backup ? vscode.Uri.file(change.backup) : vscode.Uri.parse("untitled:" + path.basename(change.path) + " (new)");
    await vscode.commands.executeCommand("vscode.diff", before, now, `${change.shown} (before ↔ after Solder's step)`, { preview: true });
  }

  /**
   * A turn's changes in one place: VS Code's changes editor with a diff a file, each from before the turn's first
   * change to it ↔ the file now (one file: a plain diff). What has no diff to show (a move that changed nothing, a
   * folder, a copy from before that's no longer kept) is returned as lines to say.
   * @param {import("./review.js").Entry[]} entries @param {string} title
   * @returns {Promise<{opened: number, notes: string[]}>}
   */
  async reviewAll(entries, title) {
    /** @type {[vscode.Uri, vscode.Uri, vscode.Uri][]} */
    const resources = [];
    /** @type {string[]} */
    const notes = [];
    for (const entry of entries) {
      const file = vscode.Uri.file(entry.path);
      const there = fs.existsSync(entry.path);
      const kept = !!entry.before && fs.existsSync(entry.before);
      if (entry.folder) { notes.push(describe(entry)); continue; }
      if (entry.kind === "moved") { notes.push(describe(entry) + " (nothing in it changed)"); continue; }
      if (entry.kind === "removed") {
        if (kept) resources.push([file, vscode.Uri.file(/** @type {string} */ (entry.before)), emptyDocument(entry.path)]);
        else notes.push(describe(entry) + " (no copy of it was kept)");
        continue;
      }
      if (!there) { notes.push(`${entry.shown} isn't there any more`); continue; }
      if (entry.kind === "added") { resources.push([file, emptyDocument(entry.path), file]); continue; }
      if (kept) resources.push([file, vscode.Uri.file(/** @type {string} */ (entry.before)), file]);
      else notes.push(describe(entry) + " (the copy from before it isn't kept any more)");
      if (entry.from) notes.push(describe({ ...entry, kind: "moved" }));
    }
    if (resources.length === 1) {
      const [file, before, after] = resources[0];
      await vscode.commands.executeCommand("vscode.diff", before, after, `${this.shown(file.fsPath)} (before ↔ after this task)`, { preview: true });
    } else if (resources.length) {
      await vscode.commands.executeCommand("vscode.changes", title, resources);
    }
    return { opened: resources.length, notes };
  }

  /**
   * A change that's waiting for your Allow, shown before it's made: the file as it is ↔ the file as the change would
   * leave it, worked out as the change itself is (plannedEdit). Nothing is changed by looking.
   * @param {string} name @param {any} args @returns {Promise<string>} "" when a diff was opened, else why there's none
   */
  async previewChange(name, args) {
    try {
      if (name === "edit_file") {
        const { file, text, found } = await this.plannedEdit(args);
        const proposed = text.slice(0, found.start) + found.replaced + text.slice(found.start + found.length);
        await vscode.commands.executeCommand("vscode.diff", file.uri, previewDocument(file.full, proposed), `${file.shown} (now ↔ if you allow this)`, { preview: true });
        return "";
      }
      if (name === "write_file") {
        const file = this.resolve(args.path);
        let exists = false;
        try { exists = fs.statSync(file.full).isFile(); } catch { exists = false; }
        await vscode.commands.executeCommand("vscode.diff", exists ? file.uri : emptyDocument(file.full), previewDocument(file.full, String(args.content ?? "")),
          `${file.shown} (${exists ? "now" : "new"} ↔ if you allow this)`, { preview: true });
        return "";
      }
      return "There's nothing to show side by side for this one: the card says what it does.";
    } catch (error) {
      if (error instanceof ToolError) return `This change wouldn't go through as it stands: ${error.message}`;
      return `The change couldn't be shown: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** @param {any} file @param {string[]} [sameName] @param {import("vscode").FileStat} [known] just checked by readFile */
  async mustBeFile(file, sameName, known, /** @type {AbortSignal|undefined} */ signal = undefined) {
    let stat;
    try { stat = known ?? await vscode.workspace.fs.stat(file.uri); } catch {
      if (signal?.aborted) throw new ToolError(RESULTS.stopped);
      throw new ToolError(RESULTS.missing(file.shown), await this.nearby(file, sameName, signal));
    }
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (stat.type & vscode.FileType.Directory) throw new ToolError(RESULTS.readFolder(file.shown), folderEntries(file.full));
    if (stat.size > 20 * 1024 * 1024) throw new ToolError(RESULTS.tooLarge(file.shown, Math.round(stat.size / 1048576)));
  }

  /**
   * A path that doesn't exist: files in the workspace with the same name (any case), or else the same name with
   * another extension, most alike first. Only suggested: nothing is read or changed in their place.
   * @param {any} file @param {string[]} [sameName] already-found same-name candidates from onlyOfName()
   * @returns {Promise<string>} the suggestion, or ""
   */
  async nearby(file, sameName, /** @type {AbortSignal|undefined} */ signal = undefined) {
    const name = path.basename(file.full);
    if (!name || /[*?[\]{}]/.test(name)) return "";
    const look = async (/** @type {string} */ glob) => {
      const out = [];
      for (const root of this.roots()) {
        if (signal?.aborted) return [];
        try {
          const found = await deadline(vscode.workspace.findFiles(new vscode.RelativePattern(root, caseless(glob)), "**/node_modules/**", NEARBY_MAX + 1), NEARBY_MS);
          out.push(...(found || []).map((/** @type {any} */ uri) => uri.fsPath));
        } catch { /* nothing to suggest */ }
        if (out.length > NEARBY_MAX) break;
      }
      return out.filter((p) => p.toLowerCase() !== file.full.toLowerCase());
    };
    let found = sameName !== undefined
      ? sameName.filter((p) => p.toLowerCase() !== file.full.toLowerCase())
      : await look("**/" + name);
    let same = true;
    const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : "";
    if (!found.length && stem) { found = await look("**/" + stem + ".*"); same = false; }
    if (!found.length) return "";
    return RESULTS.nearby(rankNearby(file.full, found).slice(0, NEARBY_MAX).map((p) => this.shown(p)), same);
  }
}

/**
 * Outline lines from DocumentSymbol trees (nested, indented) or flat SymbolInformation lists, in file
 * order: "  method start 20–45". A function's own variables (and local variables inside arrow-function
 * Variable/Constant wrappers) are left out; describe()/test() callbacks are kept cleanly and other noisy
 * callback wrappers are flattened rather than hiding nested symbols; nesting stops at three levels.
 * @param {any[]} symbols @param {(kind: number) => string} kindName @returns {string[]}
 */
function outlineEntries(symbols, kindName) {
  /** @type {string[]} */
  const out = [];
  const rangeOf = (/** @type {any} */ symbol) => symbol.range ?? symbol.location?.range;
  const LOCAL = new Set(["Variable", "Constant", "Property", "Field", "Key", "String", "Number", "Boolean", "Array", "Object", "Null"]);
  const BODY = new Set(["Function", "Method", "Constructor"]);
  const VAR_PARENT = new Set(["Variable", "Constant"]);
  const TEST_CALLBACK = /^(?:describe|suite|context|it|test)\s*\(/i;
  const walk = (/** @type {any[]} */ list, /** @type {number} */ depth, /** @type {string} */ parent) => {
    const sorted = list.filter((symbol) => symbol && rangeOf(symbol))
      .sort((a, b) => rangeOf(a).start.line - rangeOf(b).start.line);
    for (const symbol of sorted) {
      const kind = String(kindName(symbol.kind));
      if (BODY.has(parent) && LOCAL.has(kind)) continue;
      if (VAR_PARENT.has(parent) && VAR_PARENT.has(kind)) continue;
      const range = rangeOf(symbol);
      const first = range.start.line + 1;
      const last = range.end.line + 1;
      let name = String(symbol.name ?? "").replace(/\s+/g, " ").trim().slice(0, 100) || "(unnamed)";
      if (/ callback$/.test(name)) {
        if (TEST_CALLBACK.test(name)) {
          name = name.replace(/ callback$/, "");
        } else {
          // Flatten other callback wrappers so nested named functions/tests survive while local vars stay hidden.
          if (Array.isArray(symbol.children) && symbol.children.length && depth <= 2) walk(symbol.children, depth, "Function");
          continue;
        }
      }
      // Markdown headings come as "string" symbols: their name ("# Demo") says enough.
      const what = kind === "String" ? "" : kind.toLowerCase() + " ";
      out.push(`${"  ".repeat(depth)}${what}${name} ${last > first ? `${first}–${last}` : first}`);
      if (Array.isArray(symbol.children) && symbol.children.length && depth < 2) walk(symbol.children, depth + 1, kind);
    }
  };
  walk(symbols, 0, "");
  return out;
}

/**
 * Where to ask about `name` in the document: on the given line if it's there, else where an outline
 * symbol of that name is declared, else its first whole-word appearance. null when it isn't there.
 * @param {vscode.TextDocument} document @param {any[]} symbols @param {string} name @param {number} [line]
 */
function positionOf(document, symbols, name, line) {
  if (!name) return null;
  const edge = nameChars(name);
  const word = new RegExp(`(?<![${edge}])${escapeRegex(name)}(?![${edge}])`);
  const on = (/** @type {number} */ index) => {
    if (index < 0 || index >= document.lineCount) return null;
    const match = word.exec(document.lineAt(index).text);
    return match ? new vscode.Position(index, match.index) : null;
  };
  if (line) {
    const given = on(line - 1);
    if (given) return given;
  }
  /** @type {any} */
  let declared = null;
  const visit = (/** @type {any[]} */ list) => {
    for (const symbol of list) {
      if (declared) return;
      if (typeof symbol?.name === "string" && symbol.name.replace(/\s*\(.*\)$/, "") === name) declared = symbol;
      else if (Array.isArray(symbol?.children)) visit(symbol.children);
    }
  };
  visit(symbols);
  const start = declared?.selectionRange?.start ?? declared?.range?.start ?? declared?.location?.range?.start;
  if (start) {
    const at = on(start.line);
    if (at) return at;
  }
  for (let index = 0; index < document.lineCount; index++) {
    const found = on(index);
    if (found) return found;
  }
  return null;
}

/**
 * The characters that make a match part of a longer name, as a regex class's inside: letters, digits, _ and $ (a
 * PowerShell $variable, JavaScript's $el), and - when the name has one, as PowerShell's commands do (Get-Uptime isn't
 * found inside My-Get-Uptime; total still is in total-1). @param {string} name
 */
function nameChars(name) {
  return name.includes("-") ? "\\w$-" : "\\w$";
}

/** @param {string} text */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Reject reversed read_file bounds (end_line < start_line) before clamping; preserves EOF clipping when end_line >= start_line. @param {any} args */
function checkReadRange(args) {
  if (args?.end_line === undefined || args?.end_line === null) return;
  const end = Number(args.end_line);
  const start = args?.start_line !== undefined && args?.start_line !== null ? Number(args.start_line) : 1;
  if (Number.isFinite(start) && Number.isFinite(end) && end < start) {
    throw new ToolError(RESULTS.reversedRange(start, end));
  }
}

/** 1-based line numbers in `document` where `name` appears as a whole word. @param {vscode.TextDocument} document @param {string} name @returns {number[]} */
function matchingLinesOf(document, name) {
  if (!name) return [];
  const edge = nameChars(name);
  const word = new RegExp(`(?<![${edge}])${escapeRegex(name)}(?![${edge}])`);
  const lines = [];
  for (let index = 0; index < document.lineCount; index++) {
    if (word.test(document.lineAt(index).text)) lines.push(index + 1);
  }
  return lines;
}

/** Whole-word matches for `name` directly inside an open document (zero extra syscalls), formatted as shown:line:text.
 * @param {vscode.TextDocument} document @param {string} shown @param {string} name @param {boolean} caseSensitive */
function wordMatchesInDocument(document, shown, name, caseSensitive) {
  if (!name) return [];
  const edge = nameChars(name);
  const word = new RegExp(`(?<![${edge}])${escapeRegex(name)}(?![${edge}])`, caseSensitive ? "" : "i");
  const out = [];
  for (let index = 0; index < document.lineCount; index++) {
    const text = document.lineAt(index).text;
    if (word.test(text)) out.push(`${shown}:${index + 1}:${text.length > 300 ? text.slice(0, 300) + "…" : text}`);
  }
  return out;
}

/**
 * Whether a regex pattern can explicitly match across newlines: contains a real newline or unescaped
 * \n / \x0a / \u000a / \cJ outside a negated character class (so `[^\n]` and `[^\r\n]` stay single-line).
 * @param {string} pattern
 */
function patternIsMultiline(pattern) {
  /** @param {number} pos */
  const readAtom = (pos) => {
    const ch = pattern[pos];
    if (ch === "\n") return { next: pos + 1, isLf: true };
    if (ch !== "\\") return { next: pos + 1, isLf: false };
    if (pos + 1 >= pattern.length) return { next: pos + 1, isLf: false };
    const esc = pattern[pos + 1];
    if (esc === "n") return { next: pos + 2, isLf: true };
    if (esc === "x" && /^0a/i.test(pattern.slice(pos + 2, pos + 4))) return { next: pos + 4, isLf: true };
    if (esc === "u" && /^000a/i.test(pattern.slice(pos + 2, pos + 6))) return { next: pos + 6, isLf: true };
    if (esc === "c" && (pattern[pos + 2] === "J" || pattern[pos + 2] === "j")) return { next: pos + 3, isLf: true };
    return { next: pos + 2, isLf: false };
  };
  for (let i = 0; i < pattern.length;) {
    if (pattern[i] === "[") {
      i += 1;
      const negated = pattern[i] === "^";
      if (negated) i += 1;
      let first = true;
      let classHasLf = false;
      while (i < pattern.length && (first || pattern[i] !== "]")) {
        first = false;
        const atom = readAtom(i);
        if (atom.isLf) classHasLf = true;
        i = atom.next;
      }
      if (i < pattern.length && pattern[i] === "]") i += 1;
      if (!negated && classHasLf) return true;
      continue;
    }
    const atom = readAtom(i);
    if (atom.isLf) return true;
    i = atom.next;
  }
  return false;
}

/** Convert a literal multiline query to a regex whose line breaks match both LF and CRLF cleanly. @param {string} query */
function literalMultilineRegex(query) {
  return query.split(/\r?\n/).map(escapeRegex).join("\\r?\\n");
}

/** Extensions commonly imported without their suffix in path segments (e.g. require('./app')). */
const MODULE_IMPORT_EXT = /^\.(?:[cm]?[jt]sx?|py|rb|lua|ps1|psm1|s?css|less|json|vue|svelte)$/i;

/**
 * Targeted regex for move_item reference hints: matches the full filename with path/filename boundaries
 * (so `app.ts` ignores `./my-app.ts` and `./app.ts.map`) plus path-qualified module stems (`./app`, `lib/app`),
 * never spraying bare generic stems like "move" across unrelated identifiers or prose.
 * @param {string} baseName @param {boolean} folder
 */
function moveMentionRegex(baseName, folder) {
  if (!baseName) return "";
  if (folder) {
    if (baseName.length < 3) return "";
    const esc = escapeRegex(baseName);
    return `(?:[\\\\/]${esc}(?:$|[\\\\/'"\`\\s,;)])|(?:^|[^\\w$.-])${esc}[\\\\/])`;
  }
  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  if (!ext && baseName.length < 3) return "";
  const escFull = escapeRegex(baseName);
  const fullPat = `(?:^|[^\\w$.-])${escFull}(?:$|[^\\w$.-]|\\.(?:$|[^\\w$-]))`;
  if (ext && MODULE_IMPORT_EXT.test(ext) && stem.length >= 3) {
    return `(?:${fullPat}|[\\\\/]${escapeRegex(stem)}(?:$|[^\\w$.-]))`;
  }
  return fullPat;
}

/** VS Code built-in language ID for CODE_FILE extensions (used when checking closed mixed-EOL code files). @param {string} full */
function codeLanguageOf(full) {
  const ext = path.extname(full).toLowerCase();
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "typescript";
  if (ext === ".tsx") return "typescriptreact";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "javascript";
  if (ext === ".jsx") return "javascriptreact";
  if (ext === ".json") return "json";
  if (ext === ".jsonc") return "jsonc";
  if (ext === ".css") return "css";
  if (ext === ".scss") return "scss";
  if (ext === ".less") return "less";
  return "";
}

/** Normalized file-path key for a URI (case-insensitive on Windows). @param {vscode.Uri} uri */
function uriFileKey(uri) {
  return uri?.scheme === "file" && uri.fsPath ? path.resolve(uri.fsPath).toLowerCase() : String(uri?.toString?.() || "");
}

/** Normalized file-path + start position key. @param {vscode.Uri} uri @param {vscode.Range} range */
function locationStartKey(uri, range) {
  return `${uriFileKey(uri)}#${range.start.line}:${range.start.character ?? 0}`;
}

/** Normalized file-path + exact source range key (start..end when end is present). @param {vscode.Uri} uri @param {vscode.Range} range */
function locationRangeKey(uri, range) {
  const sl = range.start.line;
  const sc = range.start.character ?? 0;
  if (!range.end) return `${uriFileKey(uri)}#${sl}:${sc}`;
  return `${uriFileKey(uri)}#${sl}:${sc}-${range.end.line}:${range.end.character ?? 0}`;
}

/** Normalized file-path + 1-based line key for matching definition and reference hits. @param {vscode.Uri} uri @param {number} line */
function locationLineKey(uri, line) {
  return `${uriFileKey(uri)}:${line + 1}`;
}

/** Whether two URIs point to the same local file (case-insensitive on Windows). @param {vscode.Uri | undefined} a @param {vscode.Uri | undefined} b */
function sameFileUri(a, b) {
  return !!a && !!b && a.scheme === "file" && b.scheme === "file" && !!a.fsPath && !!b.fsPath
    && path.resolve(a.fsPath).toLowerCase() === path.resolve(b.fsPath).toLowerCase();
}

/** Location and LocationLink results as {uri, range}, deduplicated by exact source range. When `selection` is true, keeps `targetSelectionRange` (the identifier's own range). @param {any} result @param {boolean} [selection] */
function locations(result, selection = false) {
  const list = Array.isArray(result) ? result : result ? [result] : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const uri = item?.targetUri ?? item?.uri;
    const range = item?.targetSelectionRange ?? item?.targetRange ?? item?.range;
    if (!uri || !range) continue;
    const kept = !selection && item?.targetRange && item?.targetSelectionRange ? item.targetRange : range;
    const key = locationRangeKey(uri, kept);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ uri, range: kept });
  }
  return out;
}

/** The innermost outline symbol declared on that line (so a definition shows its whole body). @param {any[]} symbols @param {number} line */
function enclosing(symbols, line) {
  /** @type {any} */
  let best = null;
  const visit = (/** @type {any[]} */ list) => {
    for (const symbol of list) {
      const range = symbol?.range ?? symbol?.location?.range;
      if (!range || range.start.line > line || range.end.line < line) continue;
      const declaredAt = (symbol.selectionRange ?? range).start.line;
      if (declaredAt === line) best = range;
      if (Array.isArray(symbol.children)) visit(symbol.children);
    }
  };
  visit(symbols);
  return best;
}

/** A promise's value, or undefined once `ms` pass or `signal` aborts (a provider that hangs counts as finding nothing). @param {any} promise @param {number} ms @param {AbortSignal} [signal] */
function deadline(promise, ms, signal) {
  if (signal?.aborted || !(ms > 0)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const done = (/** @type {any} */ value) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => done(undefined);
    const timer = setTimeout(() => done(undefined), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then((value) => done(value), () => done(undefined));
  });
}

/**
 * Runs git (one fixed program, never a shell) with GIT_SAFE first. Resolves with stdout; rejects with
 * the first line of stderr (or the spawn error, whose code is ENOENT when git isn't there).
 * @param {string} git @param {string} cwd @param {string[]} args @param {AbortSignal} [signal] @returns {Promise<string>}
 */
/**
 * Switches that turn off the filter programs a repository's own config names (filter.<x>.clean, smudge and process:
 * git runs them on its files during status and diff). Filters set up for you or the whole PC (Git LFS) stay: those
 * are yours. The repository may have been copied or cloned. A status check must not run its filters.
 * @param {string} git @param {string} top the repository @param {AbortSignal} [signal] @returns {Promise<string[]>}
 */
async function quietFilters(git, top, signal) {
  let listed = "";
  try {
    listed = await runGit(git, top, ["config", "--local", "--includes", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], signal);
  } catch (error) {
    // Exit 1 is git's documented "no matching config keys"; any other failure (corrupt config, timeout, error) fails closed.
    if (/** @type {any} */ (error)?.exit === 1) return [];
    throw error;
  }
  if (listed.length >= 4_000_000) throw new Error("git config filter list exceeded safety cap");
  /** @type {string[]} */
  const off = [];
  const drivers = new Set();
  for (const entry of listed.split("\0")) {
    const key = entry.split("\n")[0].trim();
    const driver = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key)?.[1];
    if (driver) drivers.add(driver);
  }
  for (const driver of drivers) {
    for (const kind of ["clean", "smudge", "process"]) off.push("-c", `filter.${driver}.${kind}=`);
    off.push("-c", `filter.${driver}.required=false`);
  }
  return off;
}

/** @param {string} git @param {string} cwd @param {string[]} args @param {AbortSignal} [signal] @param {string[]} [extra] more -c switches, before the command */
function runGit(git, cwd, args, signal, extra = []) {
  // No git found where one may be started from: as when none is installed.
  if (!git) return Promise.reject(Object.assign(new Error("git wasn't found"), { code: "ENOENT" }));
  return new Promise((resolve, reject) => {
    const child = spawn(git, [...GIT_SAFE, ...extra, ...args], { cwd, windowsHide: true, shell: false, signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_EXTERNAL_DIFF: "" } });
    let out = "";
    let errors = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { if (out.length < 4_000_000) out += chunk; });
    child.stderr.on("data", (chunk) => { if (errors.length < 10_000) errors += chunk; });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, GIT_MS);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(Object.assign(new Error(timedOut ? `git took longer than ${GIT_MS / 1000} seconds, so it was stopped`
        : errors.trim().split(/\r?\n/)[0] || `git stopped (exit ${code})`), { exit: code }));
    });
  });
}

/**
 * git status --porcelain=v1 -z, as {path, state, label}: state "new" for untracked files.
 * @param {string} text @returns {{path: string, state: string, label: string}[]}
 */
function parseStatus(text) {
  const parts = text.split("\0");
  const out = [];
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const file = entry.slice(3);
    if (x === "?" && y === "?") { out.push({ path: file, state: "new", label: "new, not in git yet" }); continue; }
    if (x === "!" && y === "!") continue;
    // A merge conflict first: its pairs (AA, DD, AU, UA, DU, UD, UU) would read as added or deleted below.
    const conflicted = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
    if (conflicted) { out.push({ path: file, state: "changed", label: "conflicted" }); continue; }
    let label = x === "D" || y === "D" ? "deleted" : x === "A" ? "added" : x === "R" || x === "C" ? `renamed from ${parts[index + 1] ?? "?"}` : "modified";
    if (x === "R" || x === "C") index++; // the old name follows
    const staged = x !== " " && x !== "?";
    const unstaged = y !== " " && y !== "?";
    label += staged && unstaged ? " (staged and unstaged)" : staged ? " (staged)" : "";
    out.push({ path: file, state: x === "D" || y === "D" ? "deleted" : "changed", label });
  }
  return out;
}

/** git diff --numstat -z: path → "+12 −3" ("binary" for binary files). @param {string} text @returns {[string, string][]} */
function parseNumstat(text) {
  const parts = text.split("\0");
  /** @type {[string, string][]} */
  const out = [];
  for (let index = 0; index < parts.length; index++) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[index]);
    if (!match) continue;
    let file = match[3];
    if (!file) { index += 2; file = parts[index]; } // a rename: "", then the old and new names
    out.push([file, match[1] === "-" ? "binary" : `+${match[1]} −${match[2]}`]);
  }
  return out;
}

/**
 * The disk's text, when VS Code's copy of a file is unchanged by you and differs from it; else null (the same, or you
 * have unsaved changes, or it isn't text we can compare: another encoding, where VS Code is trusted). Compared as text,
 * the way Undo's check is: VS Code evens out mixed line endings when it opens a file (a script signed after it was
 * saved with LF has CRLF in its signature), and drops the BOM, so bytes never match.
 * @param {{isDirty: boolean, getText: () => string}} document @param {string} full @param {Buffer} [bytes] @returns {string | null}
 */
function diskTextIfNewer(document, full, bytes) {
  if (document.isDirty) return null;
  let disk;
  try { disk = decodeText(bytes ?? fs.readFileSync(full)); } catch { return null; }
  if (disk === null || disk.includes("\uFFFD")) return null;
  return hash(disk) === hash(document.getText()) ? null : disk;
}

/** Whether two resolved paths for the same logical `full` represent the same target
 * (tolerating transient Windows mapped-drive <-> UNC fallback when native realpath fails).
 * @param {string} a @param {string} b @param {string} full */
function sameTargetPath(a, b, full) {
  if (a === b) return true;
  if (process.platform !== "win32") return false;
  const la = a.toLowerCase(), lb = b.toLowerCase();
  if (la === lb) return true;
  const lf = path.resolve(full).toLowerCase();
  if (/^[a-z]:\\/.test(lf)) {
    if (la === lf && isNetwork(b)) return true;
    if (lb === lf && isNetwork(a)) return true;
  }
  return false;
}

/** Windows native final-path error codes where Undo records a fallback directory anchor. */
const UNDO_NATIVE_FALLBACK = new Set(["EACCES", "EPERM", "EINVAL", "ENOSYS", "ENOTSUP", "UNKNOWN", "ENOENT"]);

/** Compute a durable, privacy-safe directory-chain anchor (depth + sha256 digest)
 * for Undo destination verification when native realpath is unavailable on Windows.
 * Matches the 0.12.8 stored `change.anchor` format so existing records remain valid.
 * @param {string} full @param {string} anchorRoot @param {boolean} [plainOnly]
 * @returns {{depth: number, digest: string} | null}
 */
function directoryAnchor(full, anchorRoot, plainOnly = false) {
  const resolved = path.resolve(full);
  const trustedRoot = anchorRoot && within(resolved, anchorRoot) ? path.resolve(anchorRoot) : "";
  if (!trustedRoot) return null;
  const trustedKey = trustedRoot.toLowerCase();
  /** @param {{dev: bigint, ino: bigint, birthtimeNs: bigint}} st */
  const dirId = (st) => st.ino === 0n && process.platform === "win32"
    ? [String(st.dev), "0", "0"]
    : [String(st.dev), String(st.ino), String(st.birthtimeNs)];
  /** @type {Array<[string, string[]]>} */
  const segments = [];
  let at = path.dirname(resolved);
  for (let depth = 0; depth < 128; depth++) {
    const atKey = at.toLowerCase();
    const isTrustedRoot = atKey === trustedKey;
    let lst = null;
    if (!isTrustedRoot) {
      try { lst = fs.lstatSync(at, { bigint: true }); } catch { return null; }
    }
    const tryNative = !plainOnly && (depth === 0 || (lst && lst.isSymbolicLink()) || isTrustedRoot);
    if (tryNative) {
      try {
        const nativeDir = normalizeRealPath(fs.realpathSync.native(at));
        if (nativeDir) {
          const targetSt = lst && !lst.isSymbolicLink() ? lst : fs.statSync(at, { bigint: true });
          if (!targetSt.isDirectory()) return null;
          const payload = JSON.stringify(["native", nativeDir, path.relative(at, resolved).toLowerCase(), dirId(targetSt), segments]);
          return { depth, digest: crypto.createHash("sha256").update(payload).digest("hex") };
        }
      } catch (error) {
        if (lst?.isSymbolicLink() || !UNDO_NATIVE_FALLBACK.has(/** @type {any} */ (error)?.code || "")) return null;
      }
    }
    if (lst) {
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
      segments.push([path.basename(at) || at, dirId(lst)]);
    } else {
      let rootSt = null;
      try { rootSt = fs.statSync(at, { bigint: true }); } catch { return null; }
      if (!rootSt.isDirectory() || (!rootSt.ino && process.platform !== "win32")) return null;
      segments.push([atKey, dirId(rootSt)]);
      const payload = JSON.stringify(["plain", atKey, path.relative(at, resolved).toLowerCase(), segments]);
      return { depth, digest: crypto.createHash("sha256").update(payload).digest("hex") };
    }
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
  return null;
}

/** Async parallel counterpart of `directoryAnchor(..., true)`: captures the live directory chain
 * (every non-root ancestor via `fs.promises.lstat` plus the root via `fs.promises.stat`) in one parallel round-trip,
 * never consulting cached `_plainDirs` or `rootStat`. Preserves the `ino === 0n` mapped-drive fallback.
 * When `statusOut` is supplied, records `status: "ok" | "missing" | "symlink" | "error"` so callers can distinguish
 * genuinely absent parent folders from transient metadata failures (`EIO`/`EBUSY`/`EACCES`).
 * @param {string} full @param {string} anchorRoot @param {{status?: string}} [statusOut]
 * @returns {Promise<{depth: number, digest: string} | null>} */
async function directoryAnchorAsync(full, anchorRoot, statusOut = undefined) {
  const resolved = path.resolve(full);
  const trustedRoot = anchorRoot && within(resolved, anchorRoot) ? path.resolve(anchorRoot) : "";
  if (!trustedRoot) { if (statusOut) statusOut.status = "missing"; return null; }
  const trustedKey = trustedRoot.toLowerCase();
  /** @type {string[]} */
  const chain = [];
  let at = path.dirname(resolved);
  for (let depth = 0; depth < 128; depth++) {
    if (at.toLowerCase() === trustedKey) break;
    chain.push(at);
    const up = path.dirname(at);
    if (up === at) { if (statusOut) statusOut.status = "missing"; return null; }
    at = up;
  }
  if (at.toLowerCase() !== trustedKey) { if (statusOut) statusOut.status = "missing"; return null; }
  /** @param {{dev: bigint, ino: bigint, birthtimeNs: bigint}} st */
  const dirId = (st) => st.ino === 0n && process.platform === "win32"
    ? [String(st.dev), "0", "0"]
    : [String(st.dev), String(st.ino), String(st.birthtimeNs)];
  try {
    const [ancStats, rootSt] = await Promise.all([
      Promise.all(chain.map((dir) => fs.promises.lstat(dir, { bigint: true }))),
      fs.promises.stat(trustedRoot, { bigint: true }),
    ]);
    if (!rootSt.isDirectory() || (!rootSt.ino && process.platform !== "win32")) {
      if (statusOut) statusOut.status = "missing";
      return null;
    }
    /** @type {Array<[string, string[]]>} */
    const segments = [];
    for (let i = 0; i < chain.length; i++) {
      const lst = ancStats[i];
      if (lst.isSymbolicLink()) { if (statusOut) statusOut.status = "symlink"; return null; }
      if (!lst.isDirectory()) { if (statusOut) statusOut.status = "missing"; return null; }
      segments.push([path.basename(chain[i]) || chain[i], dirId(lst)]);
    }
    segments.push([trustedKey, dirId(rootSt)]);
    const payload = JSON.stringify(["plain", trustedKey, path.relative(trustedRoot, resolved).toLowerCase(), segments]);
    if (statusOut) statusOut.status = "ok";
    return { depth: chain.length, digest: crypto.createHash("sha256").update(payload).digest("hex") };
  } catch (error) {
    const code = /** @type {any} */ (error)?.code;
    if (statusOut) statusOut.status = (code === "ENOENT" || code === "ENOTDIR") ? "missing" : "error";
    return null;
  }
}

/** Walk `depth` parent folders up from `path.dirname(full)` to reconstruct the recorded anchor root.
 * @param {string} full @param {number} depth */
function anchorRootAtDepth(full, depth) {
  if (!Number.isInteger(depth) || depth < 0 || depth >= 128) return "";
  let at = path.dirname(path.resolve(full));
  for (let i = 0; i < depth; i++) {
    const up = path.dirname(at);
    if (up === at) return "";
    at = up;
  }
  return at;
}

/** Record an Undo-only fallback directory anchor when Windows native realpath was unavailable
 * for an existing or newly created regular non-link file. Never blocks edits or creates.
 * @param {string} full @param {string} anchorRoot @param {boolean} [leafNative] */
function destinationAnchor(full, anchorRoot, leafNative = false) {
  if (process.platform !== "win32" || !anchorRoot || leafNative) return null;
  const resolved = path.resolve(full);
  try {
    if (normalizeRealPath(fs.realpathSync.native(resolved))) return null;
  } catch (error) {
    if (!UNDO_NATIVE_FALLBACK.has(/** @type {any} */ (error)?.code || "")) return null;
    try {
      const leaf = fs.lstatSync(resolved, { bigint: true });
      if (!leaf.isFile() || leaf.isSymbolicLink()) return null;
    } catch { return null; }
  }
  return directoryAnchor(resolved, anchorRoot);
}

/** Read a file's actual bytes asynchronously off the Extension Host thread (1 async op instead of 3 sync handle calls).
 * @param {string} full @returns {Promise<Buffer>} */
function readHandleBytesAsync(full) {
  return fs.promises.readFile(full);
}

/** Async SHA-256 byte digest of a file, or undefined if missing/unreadable.
 * @param {string} full @returns {Promise<string | undefined>} */
async function safeReadDigestAsync(full) {
  try { return hashBytes(await readHandleBytesAsync(full)); }
  catch { return undefined; }
}

/** Read a file's actual bytes through a freshly opened handle, bypassing path-read caches,
 * native final-path lookups, timestamps and provider-specific file IDs.
 * @param {string} full @returns {Buffer} */
function readHandleBytes(full) {
  const fd = fs.openSync(full, "r");
  try { return fs.readFileSync(fd); }
  finally { fs.closeSync(fd); }
}

/** Read a file's SHA-256 byte digest through a fresh handle, or undefined if missing/unreadable.
 * @param {string} full @returns {string | undefined} */
function safeReadDigest(full) {
  try { return hashBytes(readHandleBytes(full)); }
  catch { return undefined; }
}

/** Decode raw disk bytes in the document's encoding (or Solder's UTF-8/UTF-16/1252 decoder).
 * @param {any} document @param {Buffer} raw @returns {Promise<string | null>} */
async function decodeForDocument(document, raw) {
  const encoding = legacyEncodingOf(document);
  const api = /** @type {any} */ (vscode.workspace);
  if (encoding && encoding !== "windows1252") {
    try { return typeof api.decode === "function" ? String(await api.decode(raw, { encoding })) : null; }
    catch { return null; }
  }
  return decodeText(raw);
}

/** Whether text contains mixed line endings (e.g. both CRLF and bare LF, or standalone CR with another kind). @param {string} text */
function hasMixedEol(text) {
  const hasCrlf = text.includes("\r\n");
  const hasBareLf = /(?:^|[^\r])\n/.test(text);
  const hasBareCr = /\r(?!\n)/.test(text);
  return (hasCrlf && hasBareLf) || (hasBareCr && (hasCrlf || hasBareLf));
}

/** Whether a raw buffer starts with a UTF-8 or UTF-16 BOM. @param {Buffer} raw */
function hasUtfBom(raw) {
  return (raw[0] === 0xff && raw[1] === 0xfe)
    || (raw[0] === 0xfe && raw[1] === 0xff)
    || (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf);
}

/**
 * Re-encode `text` using the exact encoding and BOM detected on `raw` without normalizing line endings,
 * returning null if `text` cannot be represented cleanly (e.g. non-Windows-1252 character or NUL in a Windows-1252 file).
 * Used with a byte round-trip check (`Buffer.compare(encodeExact(raw, decoded), raw) === 0`) to refuse lossy inputs.
 * @param {Buffer} raw @param {string} text @returns {Buffer | null}
 */
function encodeExact(raw, text) {
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  }
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    const le = Buffer.from(text, "utf16le");
    for (let i = 0; i + 1 < le.length; i += 2) { const b = le[i]; le[i] = le[i + 1]; le[i + 1] = b; }
    return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
  }
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
  }
  if (isWindows1252(raw)) {
    if (text.includes("\0")) return null;
    return encodeWindows1252(text);
  }
  return Buffer.from(text, "utf8");
}

/**
 * Normalize mixed-EOL text to LF while storing ONLY the compact LF-space offsets of `\r\n` pairs
 * (avoids per-character array allocations on multi-megabyte mixed-EOL files).
 * @param {string} rawText
 */
function normalizeWithOffsetMap(rawText) {
  const lfText = rawText.replace(/\r\n?/g, "\n");
  /** @type {number[]} */
  const crlfLfPos = [];
  let removed = 0;
  for (let r = rawText.indexOf("\r\n"); r >= 0; r = rawText.indexOf("\r\n", r + 2)) {
    crlfLfPos.push(r - removed);
    removed++;
  }
  return { lfText, crlfLfPos };
}

/** Map an LF-space character offset back to its exact `rawText` offset in O(log K). @param {number[]} crlfLfPos @param {number} lfPos */
function lfOffsetToRaw(crlfLfPos, lfPos) {
  let lo = 0;
  let hi = crlfLfPos.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (crlfLfPos[mid] < lfPos) lo = mid + 1;
    else hi = mid;
  }
  return lfPos + lo;
}

/** Dominant line ending in mixed-EOL text (used only for newly inserted multi-line replacements). @param {string} rawText */
function dominantEol(rawText) {
  const crlf = (rawText.match(/\r\n/g) || []).length;
  const bareLf = (rawText.match(/(?:^|[^\r])\n/g) || []).length;
  return crlf > bareLf ? "\r\n" : "\n";
}

/**
 * Apply a `planEdit` result (computed on LF-normalized text) back onto `rawText` via `crlfLfPos`, preserving all
 * unrelated line endings byte-for-byte — including between separate matches in `replace_all`.
 * @param {string} rawText @param {string} lfText @param {number[]} crlfLfPos @param {any} args
 * @param {{old: string, found: {start: number, length: number, replaced: string, note: string, places?: number[]}}} planned
 */
function applyMixedEolPlan(rawText, lfText, crlfLfPos, args, planned) {
  const fallbackEol = dominantEol(rawText);
  const adaptEol = (/** @type {string} */ replacement, /** @type {string} */ replacedRaw) => {
    if (!replacement.includes("\n")) return replacement;
    const spanCrlf = replacedRaw.includes("\r\n");
    const spanBareLf = /(?:^|[^\r])\n/.test(replacedRaw);
    const localEol = spanCrlf && !spanBareLf ? "\r\n" : spanBareLf && !spanCrlf ? "\n" : fallbackEol;
    return localEol === "\n" ? replacement : replacement.replace(/\n/g, localEol);
  };
  if (args.replace_all === true || args.replace_all === "true") {
    const old = planned.old;
    const rep = toEol(String(args.new_text), "\n");
    let out = "";
    let lastRaw = 0;
    for (let pos = lfText.indexOf(old); pos >= 0; pos = lfText.indexOf(old, pos + old.length)) {
      const rawStart = lfOffsetToRaw(crlfLfPos, pos);
      const rawEnd = lfOffsetToRaw(crlfLfPos, pos + old.length);
      out += rawText.slice(lastRaw, rawStart) + adaptEol(rep, rawText.slice(rawStart, rawEnd));
      lastRaw = rawEnd;
    }
    return out + rawText.slice(lastRaw);
  }
  const rawStart = lfOffsetToRaw(crlfLfPos, planned.found.start);
  const rawEnd = lfOffsetToRaw(crlfLfPos, planned.found.start + planned.found.length);
  return rawText.slice(0, rawStart) + adaptEol(planned.found.replaced, rawText.slice(rawStart, rawEnd)) + rawText.slice(rawEnd);
}

/** A clean editor can lag behind disk. Give the watcher time to catch up. Never
 * write a disk snapshot back to trigger a reload, even when the watcher fails.
 * Reads actual bytes asynchronously and returns their SHA-256 digest (undefined when dirty).
 * @param {vscode.TextDocument} document @param {any} file @param {AbortSignal} [signal]
 * @param {Buffer} [initialRaw] @param {{mixedEol?: boolean}} [meta]
 * @returns {Promise<string | undefined>} */
async function freshen(document, file, signal, initialRaw = undefined, meta = undefined) {
  /** @type {{raw: Buffer, digest: string, bytesDigest: string} | undefined} */
  let diskSnap;
  let docVer = -1;
  let docDigest = "";
  const isBehind = async (first = false) => {
    if (document.isDirty) return false;
    let raw;
    if (first && initialRaw !== undefined) {
      raw = initialRaw;
    } else {
      try { raw = await readHandleBytesAsync(file.full); }
      catch { throw new ToolError(RESULTS.unverified(file.shown)); }
    }
    const bytesDigest = hashBytes(raw);
    if (first || bytesDigest !== diskSnap?.bytesDigest) {
      const decoded = await decodeForDocument(document, raw);
      if (decoded === null) throw new ToolError(RESULTS.unverified(file.shown));
      if (meta) meta.mixedEol = hasMixedEol(decoded);
      diskSnap = { raw, digest: hash(decoded), bytesDigest };
    }
    const ver = typeof document.version === "number" ? document.version : -1;
    if (ver < 0 || ver !== docVer) {
      docVer = ver;
      if (document.getText().includes("\uFFFD") && isWindows1252(diskSnap.raw)) throw new ToolError(RESULTS.legacyOpen);
      docDigest = hash(document.getText());
    }
    return diskSnap.digest !== docDigest;
  };
  for (let waited = 0; waited <= 500; waited += 50) {
    if (signal?.aborted) throw new ToolError(TEXTS.notRunStopped);
    if (!await isBehind(waited === 0)) return document.isDirty ? undefined : diskSnap?.bytesDigest;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new ToolError(RESULTS.changedOnDisk(file.shown));
}

/**
 * A stat's failure that says for sure there's nothing at the path (VS Code's FileNotFound, or Node's ENOENT; a parent
 * that's a file, too). Anything else (a share that didn't answer in time) says nothing about whether it's there.
 * @param {any} error
 */
function notFoundError(error) {
  const code = error?.code;
  return code === "FileNotFound" || code === "ENOENT" || code === "FileNotADirectory" || code === "ENOTDIR"
    || /^EntryNotFound/.test(String(error?.name ?? ""));
}

/** @param {Buffer} data */
function hashBytes(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Compare and write on the same handle without truncating on open or
 * yielding between verification and dispatch. @param {string} full
 * @param {Buffer} expected @param {Buffer} next @param {() => void} [markMutating] */
function replaceClosedBytes(full, expected, next, markMutating) {
  const fd = fs.openSync(full, "r+");
  try {
    const current = fs.readFileSync(fd);
    if (!current.equals(expected)) throw new ToolError(TEXTS.targetChanged);
    markMutating?.();
    let offset = 0;
    while (offset < next.length) {
      const written = fs.writeSync(fd, next, offset, next.length - offset, offset);
      if (!written) throw new ToolError(TEXTS.targetChanged);
      offset += written;
    }
    fs.ftruncateSync(fd, next.length);
    if (!readHandleBytes(full).equals(next)) throw new ToolError(TEXTS.targetChanged);
  } finally { fs.closeSync(fd); }
}

/** The encoding VS Code keeps an open document in, when it's a legacy one (not UTF-8 or UTF-16), else "".
 * @param {any} document */
function legacyEncodingOf(document) {
  const name = typeof document?.encoding === "string" ? document.encoding.toLowerCase() : "";
  return name && !/^utf(?:8|16)/.test(name) ? name : "";
}

/** Refuse, before anything is backed up or changed, text an open Windows-1252 document can't save as it is: VS Code
 * would write another character in its place and go on showing it. A NUL too, as for the file closed: Solder would
 * read the file as binary afterwards. @param {any} document @param {string} text */
function keepsText(document, text) {
  if (legacyEncodingOf(document) === "windows1252" && (encodeWindows1252(text) === null || text.includes("\0"))) {
    throw new ToolError(RESULTS.legacyEncoding);
  }
}

/**
 * The saved text, once the bytes on disk read back in the document's legacy encoding as the text the save was given: a
 * character that encoding hasn't got is written as another, while the editor still shows it. That is the editor's text
 * when the save left it clean, and the text Solder put there when typing came during the save (what was read back from
 * the disk then is no evidence). Line endings and a byte-order mark aren't differences. A mismatch fails the commit as
 * one that happened, so the backup stays and the change is one to check.
 * @param {any} document @param {any} file @param {string} saved @param {string} expected @returns {Promise<string>}
 */
async function committedAs(document, file, saved, expected) {
  const encoding = legacyEncodingOf(document);
  const api = /** @type {any} */ (vscode.workspace);
  if (!encoding || (encoding !== "windows1252" && typeof api.decode !== "function")) return saved;
  const given = document.isDirty ? expected : saved;
  const lines = (/** @type {string} */ text) => text.replace(/\r\n?/g, "\n");
  const want = encoding === "windows1252" ? encodeWindows1252(given) : null;
  let same = false;
  try {
    const raw = await readHandleBytesAsync(file.full);
    same = encoding === "windows1252" ? !!want && lines(want.toString("latin1")) === lines(raw.toString("latin1"))
      : hash(await api.decode(raw, { encoding })) === hash(given);
  } catch { /* the save happened: what it wrote can't be read back, so it's one to check */ }
  if (!same) throw new SavedOtherwise(TEXTS.targetChanged);
  return saved;
}

/**
 * Apply a versioned WorkspaceEdit to an open document and save it, comparing actual disk bytes
 * asynchronously rather than issuing 3× synchronous handle reads over high-latency shares:
 * - Reuses `diskBefore` already verified by `freshen()` / `writeFile` before `applyEdit`, then verifies
 *   unchanged disk bytes asynchronously right before `document.save()` to catch external writers during `applyEdit`.
 * - Recognizes when VS Code Auto Save already cleanly saved during applyEdit (or right as
 *   document.save() returned false) without issuing a second write.
 * - Never rolls the editor back to stale old text when a failed/rejected save may have touched disk.
 * - Preserves concurrent user typing and external writes.
 * @param {vscode.WorkspaceEdit} edit @param {any} file @param {vscode.TextDocument} document
 * @param {string} was @param {string} expected @param {string | undefined} diskBefore
 * @param {any} change @param {any} ctx @param {() => vscode.TextDocument | undefined} current
 * @param {() => void} [markMutating] @returns {Promise<string>}
 */
async function applyAndSaveText(edit, file, document, was, expected, diskBefore, change, ctx, current, markMutating) {
  // 1. Pre-apply verification: recheck disk bytes and pinned scope when commitText didn't already verify them synchronously.
  if (!ctx?._preDiskVerified) {
    if (diskBefore !== undefined) {
      const preDisk = await safeReadDigestAsync(file.full);
      if (preDisk !== diskBefore) throw new ToolError(TEXTS.targetChanged);
    }
    if (file.scopeCurrent && !file.scopeCurrent()) throw new ToolError(TEXTS.targetChanged);
  }
  if (ctx.signal?.aborted) throw new ToolError(TEXTS.notRunStopped);
  if (document.isClosed || document.getText() !== was) throw new ToolError(TEXTS.targetChanged);

  // 2. Apply the versioned edit in VS Code.
  markMutating?.();
  let appliedOk = false;
  try {
    appliedOk = !!(await vscode.workspace.applyEdit(edit));
  } catch (error) {
    const diskNow = await safeReadDigestAsync(file.full);
    if (diskBefore !== undefined && diskNow === diskBefore && !document.isClosed && document.isDirty && document.getText() !== was) {
      throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
    }
    throw error;
  }
  if (!appliedOk) {
    if (!document.isClosed && document.isDirty && document.getText() !== was) {
      const diskNow = await safeReadDigestAsync(file.full);
      if (diskBefore !== undefined && diskNow === diskBefore) throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
      throw new SaveUncertain(RESULTS.checkSave(file.shown));
    }
    throw new ToolError(RESULTS.notApplied(file.shown));
  }

  /** Verify a clean document matches disk (e.g. saved by VS Code Auto Save) without a second write. */
  const verifyCleanSaved = async () => {
    let diskRaw;
    try { diskRaw = await readHandleBytesAsync(file.full); }
    catch { throw new SaveUncertain(RESULTS.checkSave(file.shown)); }
    if ((file.scopeCurrent && !file.scopeCurrent()) || (ctx._checkParentAnchor && !(await ctx._checkParentAnchor()))) {
      throw new SaveUncertain(RESULTS.checkSave(file.shown));
    }
    const decoded = await decodeForDocument(document, diskRaw);
    const docText = document.getText();
    if (decoded === null || hash(decoded) !== hash(docText)) {
      throw new SaveUncertain(RESULTS.checkSave(file.shown));
    }
    if (hash(docText) !== hash(expected)) {
      // Only treat a formatted/transformed save as committed if disk actually changed from diskBefore.
      if (diskBefore !== undefined && hashBytes(diskRaw) === diskBefore) {
        throw new SaveUncertain(RESULTS.checkSave(file.shown));
      }
      if (change) change.uncertain = true;
    }
    return committedAs(document, file, docText, expected);
  };

  // 3. Post-apply checks before calling document.save().
  if (document.isClosed) {
    const diskNow = await safeReadDigestAsync(file.full);
    if (diskBefore !== undefined && diskNow === diskBefore) throw new SaveReverted(RESULTS.notSaved(file.shown));
    throw new SaveUncertain(RESULTS.checkSave(file.shown));
  }
  // VS Code Auto Save (or an on-change save participant) may have already saved cleanly during applyEdit.
  if (!document.isDirty) return verifyCleanSaved();

  const appliedVersion = document.version;
  const applied = document.getText();
  if (hash(applied) !== hash(expected)) {
    throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
  }
  let saveBaseline = diskBefore;
  if (diskBefore !== undefined) {
    // Run ALL filesystem-dependent checks (scope, parent directory chain, admission, active editor) BEFORE the
    // final disk comparison so any peer write during those lookups is caught, then keep only pure in-memory
    // checks immediately before document.save().
    if ((file.scopeCurrent && !file.scopeCurrent())
      || (ctx._checkParentAnchor && !(await ctx._checkParentAnchor()))
      || (ctx.checkAdmission && !ctx.checkAdmission())
      || current() !== document) {
      throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
    }
    let postRaw;
    try { postRaw = await readHandleBytesAsync(file.full); }
    catch { throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown)); }
    if (hashBytes(postRaw) !== diskBefore) {
      throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
    }
    // Pure in-memory final checks immediately before document.save() (zero filesystem syscalls).
    const docsNow = vscode.workspace.textDocuments;
    const stillOpen = !Array.isArray(docsNow) || docsNow.includes(document);
    if (ctx.signal?.aborted
      || (file.scopeRootsCurrent && !file.scopeRootsCurrent())
      || !stillOpen
      || document.isClosed || !document.isDirty
      || document.version !== appliedVersion || document.getText() !== applied) {
      throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
    }
  } else {
    // Already-dirty file: read saveBaseline FIRST (and note mixed disk EOLs at zero extra cost), then verify
    // parent chain, scope, admission, active editor, cancellation, version, and text with zero awaits before save().
    try {
      const baseRaw = await readHandleBytesAsync(file.full);
      saveBaseline = hashBytes(baseRaw);
      if (ctx?._saveMeta && !ctx._saveMeta.diskMixedEol) {
        const decodedBase = await decodeForDocument(document, baseRaw);
        if (decodedBase !== null && hasMixedEol(decodedBase)) ctx._saveMeta.diskMixedEol = true;
      }
    } catch {
      saveBaseline = undefined;
    }
    if (ctx._checkParentAnchor && !(await ctx._checkParentAnchor())) {
      throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
    }
    if (ctx.signal?.aborted
      || (file.scopeCurrent && !file.scopeCurrent())
      || (ctx.checkAdmission && !ctx.checkAdmission())
      || current() !== document
      || document.isClosed || !document.isDirty
      || document.version !== appliedVersion || document.getText() !== applied) {
      throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
    }
  }

  // 4. Request VS Code to save.
  let saved = false;
  let saveError = null;
  try {
    saved = !!(await document.save());
  } catch (error) {
    saveError = error;
    saved = false;
  }
  const changed = document.version !== appliedVersion || document.getText() !== applied;
  if (saved && !document.isDirty) {
    // Authoritative clean VS Code save (zero extra disk reads for UTF-8/UTF-16).
    if (change && hash(document.getText()) !== hash(expected)) change.uncertain = true;
    return committedAs(document, file, document.getText(), expected);
  }
  if (saved && changed) {
    // Save succeeded while the user typed newer unsaved text: record committed disk bytes, keep user typing intact.
    let disk = null;
    try { disk = await decodeForDocument(document, await readHandleBytesAsync(file.full)); } catch { disk = null; }
    if (disk !== null) {
      if (change && hash(disk) !== hash(expected)) change.uncertain = true;
      return committedAs(document, file, disk, expected);
    }
    throw new SaveUncertain(RESULTS.checkSave(file.shown));
  }
  // document.save() returned false without rejecting because Auto Save already saved the document cleanly.
  if (!saveError && !document.isDirty && !document.isClosed) {
    return verifyCleanSaved();
  }

  // Save failed or rejected: confirm disk is untouched BEFORE considering any editor rollback.
  const diskAfter = await safeReadDigestAsync(file.full);
  const diskUnchanged = saveBaseline !== undefined && diskAfter !== undefined && diskAfter === saveBaseline;
  if (!diskUnchanged) {
    // Disk changed (or could not be verified unchanged): never roll the editor back to stale old text.
    throw new SaveUncertain(RESULTS.checkSave(file.shown));
  }
  if (changed) {
    // Disk is untouched, but user typed during the failed save: never revert over user typing.
    if (!change) throw new ToolError(RESULTS.notSaved(file.shown));
    throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
  }
  if (!document.isClosed) {
    let reverted = false;
    try {
      const back = new vscode.WorkspaceEdit();
      back.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(applied.length)), was);
      reverted = !!(await vscode.workspace.applyEdit(back));
    } catch { reverted = false; }
    if (!reverted) throw new UnsavedEdit(RESULTS.unsavedEdit(file.shown));
  }
  throw new SaveReverted(RESULTS.notSaved(file.shown));
}

/**
 * A name for a backup in a chat's backups folder: the time, a random part, then the file's own name (so Review shows
 * it as that kind of file). The random part keeps apart two files of the same name backed up in the same moment
 * (src/a/config.js and src/b/config.js in one reply). @param {string} folder @param {string} full
 */
function backupPath(folder, full) {
  return path.join(folder, `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}-${path.basename(full)}`);
}

/** Which task a change is in: the chat, and how many messages you've sent in it. @param {any} chat */
function taskOf(chat) {
  return `${chat?.id ?? ""}:${(chat?.messages ?? []).filter((/** @type {any} */ m) => m.role === "user").length}`;
}

/** @param {string} text */
function hash(text) {
  return crypto.createHash("sha1").update(String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")).digest("hex");
}

/** Text with Authenticode signature blocks removed completely (begin through end, plus trailing whitespace). @param {string} text */
function stripSignatureBlock(text) {
  const normalized = String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!SIGNED.test(normalized)) return normalized.trimEnd();
  const lines = normalized.split("\n");
  for (const [first, last] of signatureBlocks(lines).reverse()) {
    if (first > 0) lines.splice(first - 1, last - first + 3);
  }
  return lines.join("\n").trimEnd();
}

/** Whether a file is shown in an editor tab (not just opened by Solder in the background). @param {string} full */
/**
 * Open a file in a tab without bringing it forward (the editor in view and the cursor stay where they are). Pinned,
 * so it doesn't replace a preview tab. Records the exact VS Code Tab instance created and tracks user interaction
 * (cursor/selection move, edit, close/reopen, or split) so cleanup only ever closes that exact untouched clean tab.
 * @param {any} file @returns {Promise<{opened: boolean, tab: vscode.Tab | null, autoActivated: boolean, touched: () => boolean, dispose: () => void}>}
 */
async function openInBackground(file) {
  const noop = { opened: false, tab: /** @type {vscode.Tab | null} */ (null), autoActivated: false, touched: () => false, dispose: () => {} };
  const key = file.full.toLowerCase();
  const allTabs = () => (vscode.window?.tabGroups?.all ?? []).flatMap((group) => group.tabs);
  const tabMatchesPath = (/** @type {vscode.Tab} */ tab) => {
    const uri = /** @type {any} */ (tab.input)?.uri;
    return !!uri && uri.scheme === "file" && uri.fsPath.toLowerCase() === key;
  };
  const before = vscode.window.activeTextEditor;
  const hadTab = shownInEditor(file.full);
  const tabsBefore = new Set(allTabs());
  try { await vscode.commands.executeCommand("vscode.open", file.uri, { background: true, preview: false, preserveFocus: true }); }
  catch { return noop; }
  const openedTab = allTabs().find((tab) => !tabsBefore.has(tab) && tabMatchesPath(tab)) ?? null;
  const now = vscode.window.activeTextEditor;
  const activatedSelf = !!now && now.document.uri.fsPath.toLowerCase() === key;
  if (before && now && now !== before && activatedSelf) {
    if (openedTab) await closeTab(file, true, openedTab); // this VS Code ignored "background": put the view back as it was
    return noop;
  }
  if (!openedTab) return noop;
  // Empty editor area: VS Code activates the newly created tab automatically even with background:true.
  const autoActivated = !before && !hadTab && (activatedSelf || !!openedTab.isActive);
  let leftOnce = !autoActivated;
  let userTouched = false;
  /** @type {{dispose: () => void}[]} */
  const subs = [];
  const onActive = vscode.window.onDidChangeActiveTextEditor?.((ed) => {
    const activeKey = ed?.document?.uri?.fsPath?.toLowerCase();
    if (activeKey === key) {
      if (leftOnce) userTouched = true;
    } else if (ed || !openedTab.isActive) {
      leftOnce = true;
    }
  });
  const onSel = vscode.window.onDidChangeTextEditorSelection?.((ev) => {
    if (ev.kind && ev.textEditor?.document?.uri?.fsPath?.toLowerCase() === key) userTouched = true;
  });
  const onDoc = vscode.workspace.onDidChangeTextDocument?.((ev) => {
    if (ev.document?.isDirty && ev.document?.uri?.fsPath?.toLowerCase() === key) userTouched = true;
  });
  const onTabs = vscode.window.tabGroups?.onDidChangeTabs?.((ev) => {
    if (ev.closed?.includes(openedTab) || ev.opened?.some((tab) => tab !== openedTab && tabMatchesPath(tab))) {
      userTouched = true;
    } else if (ev.changed?.includes(openedTab)) {
      if (!openedTab.isActive) leftOnce = true;
      else if (leftOnce) userTouched = true;
    }
  });
  if (onActive) subs.push(onActive);
  if (onSel) subs.push(onSel);
  if (onDoc) subs.push(onDoc);
  if (onTabs) subs.push(onTabs);
  return {
    opened: true,
    tab: openedTab,
    autoActivated,
    touched: () => userTouched,
    dispose: () => { for (const s of subs) try { s.dispose(); } catch { /* ignore */ } },
  };
}

/** Close the specific Tab opened by Solder for a check (never closes dirty tabs, user-reopened/split tabs, or active tabs unless `force`).
 * @param {any} file @param {boolean} [force] @param {vscode.Tab | null} [targetTab] */
async function closeTab(file, force = false, targetTab = null) {
  const key = file.full.toLowerCase();
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath.toLowerCase() === key);
  if (doc?.isDirty) return;
  const liveTabs = (vscode.window?.tabGroups?.all ?? []).flatMap((group) => group.tabs);
  const tabs = targetTab
    ? (liveTabs.includes(targetTab) && !targetTab.isDirty && (force || !targetTab.isActive) ? [targetTab] : [])
    : liveTabs.filter((tab) => {
      const uri = /** @type {any} */ (tab.input)?.uri;
      return !!uri && uri.scheme === "file" && uri.fsPath.toLowerCase() === key && !tab.isDirty && (force || !tab.isActive);
    });
  if (tabs.length) await Promise.resolve(vscode.window.tabGroups.close(tabs, true)).catch(() => {});
}

/**
 * A search glob for ripgrep, read as find_files reads one: backslashes as slashes, no leading "./", and a folder
 * ("src", "src/") as everything in it. @param {string} root @param {string} glob
 */
function rgGlob(root, glob) {
  let clean = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (clean.endsWith("/")) return clean + "**";
  if (!/[*?[\]{}]/.test(clean)) {
    try { if (fs.statSync(path.join(root, clean)).isDirectory()) return clean.replace(/\/+$/, "") + "/**"; } catch { /* a file name or pattern */ }
  }
  return clean;
}

/** A folder's own entries for the model, folders marked with "/", capped. @param {string} full @returns {string} */
function folderEntries(full) {
  let entries;
  try { entries = fs.readdirSync(full, { withFileTypes: true }); } catch { return ""; }
  const names = entries.filter((entry) => entry.name !== ".git")
    .map((entry) => entry.name + (entry.isDirectory() ? "/" : ""))
    .sort((a, b) => (b.endsWith("/") ? 1 : 0) - (a.endsWith("/") ? 1 : 0) || a.localeCompare(b));
  if (!names.length) return RESULTS.folderEmpty;
  return RESULTS.folderHas(names.slice(0, FOLDER_ENTRIES_MAX), names.length);
}

function shownInEditor(full) {
  const key = full.toLowerCase();
  return (vscode.window?.tabGroups?.all ?? []).some((group) => group.tabs.some((tab) => {
    const input = /** @type {any} */ (tab.input);
    const uri = input?.uri ?? input?.modified;
    return !!uri && uri.scheme === "file" && uri.fsPath.toLowerCase() === key;
  }));
}

/** A dangling link or an unreadable entry is not a safe rollback destination. @param {string} full */
function vacant(full) {
  try { fs.lstatSync(full); return false; }
  catch (error) { return /** @type {any} */ (error).code === "ENOENT"; }
}

/** A bounded fingerprint that survives a rename but not an atomic replacement
 * or a write through an open handle. An empty result never authorizes Trash.
 * @param {string} full */
function collisionStamp(full) {
  const digest = crypto.createHash("sha256");
  let remaining = 5 * 1024 * 1024, entries = 0;
  /** @param {string} at @param {string} relative @returns {boolean} */
  const visit = (at, relative) => {
    if (++entries > 1024) return false;
    const st = fs.lstatSync(at, { bigint: true });
    if ((!st.ino && process.platform !== "win32") || (!st.isFile() && !st.isDirectory())) return false;
    const id = st.ino
      ? [relative, String(st.dev), String(st.ino)]
      : [relative, String(st.dev), "0", String(st.size)];
    if (st.isDirectory()) {
      digest.update(JSON.stringify([...id, "directory"]));
      for (const name of fs.readdirSync(at).sort()) {
        if (!visit(path.join(at, name), path.join(relative, name))) return false;
      }
    } else {
      remaining -= Number(st.size);
      if (remaining < 0) return false;
      digest.update(JSON.stringify([...id, hashBytes(fs.readFileSync(at))]));
    }
    const after = fs.lstatSync(at, { bigint: true });
    return st.dev === after.dev && st.ino === after.ino && st.size === after.size
      && (st.ino ? st.ctimeNs === after.ctimeNs : st.mtimeNs === after.mtimeNs);
  };
  try { return visit(full, "") ? digest.digest("hex") : ""; }
  catch { return ""; }
}

/** A folder's whole tree as one stamp: every file's path, size and time, so any change in it shows. @param {string} full */
function treeStamp(full, metadataOnly = false) {
  const parts = [];
  let truncated = false;
  const walk = (/** @type {string} */ dir, /** @type {string} */ rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { truncated = true; return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (parts.length > 50_000) { truncated = true; return; }
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) { parts.push(rel + entry.name + "/"); walk(next, rel + entry.name + "/"); }
      else {
        if (metadataOnly) {
          try {
            const stat = fs.lstatSync(next);
            parts.push([rel + entry.name, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":"));
          } catch { truncated = true; }
          continue;
        }
        const st = stampOf(next);
        if (st.startsWith("s:")) truncated = true;
        parts.push(rel + entry.name + ":" + st);
      }
    }
  };
  walk(full, "");
  return (truncated ? "tree-truncated:" : "tree:") + hash(parts.join("\n"));
}

/**
 * What a file holds, to tell later whether it's been changed: a hash of its content (up to 5 MB; past that, its size).
 * By content, not time, so a file put back as it was (Undo all undoing a later edit first) counts as unchanged.
 * @param {string} full
 */
function stampOf(full) {
  try {
    const stat = fs.statSync(full);
    return stat.size <= 5 * 1024 * 1024 ? "b:" + crypto.createHash("sha1").update(fs.readFileSync(full)).digest("hex") : `s:${stat.size}`;
  } catch { return ""; }
}

/** Lines in a piece of text, not counting the empty one after a final newline. @param {string} text */
function lineCount(text) {
  return text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
}

/** The highest folder on the way to `folder` that doesn't exist yet ("" if it all does). @param {string} folder @param {Map<string, {at:number}>} [plainCache] */
function firstMissing(folder, plainCache = undefined) {
  if (plainCache) {
    const cached = plainCache.get(path.resolve(folder).toLowerCase());
    if (cached && Date.now() - cached.at < PATH_CACHE_TTL_MS) return "";
  }
  let missing = "";
  for (let at = folder; !fs.existsSync(at) && path.dirname(at) !== at; at = path.dirname(at)) missing = at;
  return missing;
}

/** Remove folders a step made, from `from` up to `top`, while they're empty. @param {string} from @param {string} [top] */
function removeEmpty(from, top) {
  if (!top) return;
  for (let at = from; within(at, top); at = path.dirname(at)) {
    try { if (fs.readdirSync(at).length) return; fs.rmdirSync(at); } catch { return; }
    if (at.toLowerCase() === top.toLowerCase()) return;
  }
}

/**
 * Read-only documents Solder shows beside a file in a diff: an empty one (the "before" of a new file, the "after" of a
 * removed one), and a change as it would be, before you allow it. Registered the first time one is needed.
 */
const PREVIEW_SCHEME = "solder-preview";
/** @type {Map<string, string>} by the document's path part */
const previews = new Map();
let previewsRegistered = false;
let previewCount = 0;

/** A read-only document holding `text`, named after `file` (so it's coloured as that kind of file). @param {string} file @param {string} text */
function previewDocument(file, text) {
  if (!previewsRegistered) {
    previewsRegistered = true;
    vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, { provideTextDocumentContent: (uri) => previews.get(uri.path) ?? "" });
  }
  const key = `/${text ? `p${++previewCount}` : "empty"}/${path.basename(file)}`;
  if (text) {
    previews.set(key, text);
    // A few are kept (a diff tab left open still shows its text); older ones go.
    for (const old of [...previews.keys()].slice(0, Math.max(0, previews.size - 40))) previews.delete(old);
  }
  return vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: key });
}

/** An empty read-only document, named after `file`. @param {string} file */
function emptyDocument(file) {
  return previewDocument(file, "");
}

/** High-value checkpoints where an edit can run hooks/tasks or alter Git/VS Code configuration directly. Lower case. */
const PROGRAM_FOLDERS = [".git", ".vscode"];
const PROGRAM_FILES = [".gitattributes", ".gitmodules", ".gitconfig"];
const WORKSPACE_FILE = ".code-workspace";
const RUNS_PROGRAMS = (/** @type {string} */ what) =>
  `It changes ${what}, where a change can make programs run (git's hooks and filters, VS Code's tasks and settings).`;

/**
 * The written path, its resolved name and any further alias (e.g. a short
 * name under a mapped root). Check each for both program and instruction
 * files in this synchronous decision. Recompute at every guard.
 * @param {string} full
 */
function approvalPaths(full, real = realPath(full), leafNative = false) {
  if (real === full) return [full];
  return leafNative ? [full, real] : [...new Set([full, real, realPath(real)])];
}

/**
 * The git or VS Code folder or file a path is in, as written, or "". A name's stream suffix (".gitattributes::$DATA",
 * "file:stream") is left out: NTFS writes that to the file itself, so it would otherwise slip past (for a file that
 * isn't there yet, whose real path can't be asked). @param {string} full
 */
function runsPrograms(full) {
  const parts = nameParts(full);
  const folder = parts.slice(0, -1).find((part) => PROGRAM_FOLDERS.includes(part));
  if (folder) return folder;
  const last = parts[parts.length - 1];
  // A workspace file (name.code-workspace) holds the same settings and tasks as .vscode does.
  return PROGRAM_FOLDERS.includes(last) || PROGRAM_FILES.includes(last) || last.endsWith(WORKSPACE_FILE) ? last : "";
}

/** A path's parts, lower-cased, each without a stream suffix or the dots and spaces Windows drops from a name's end.
 * @param {string} full */
function nameParts(full) {
  return path.resolve(full).split(/[\\/]/).map((part) => part.replace(/:.*$/, "").replace(/[. ]+$/, "").toLowerCase());
}

/** A project's own folder: its name, its skills and its skill switches. */
const PROJECT_FOLDER = ".solder";

/**
 * The rules file a path is, or the project folder it is (or is in): what the model is given as instructions in later
 * chats, so a change there outlasts the chat that made it. As written, or once Windows has resolved it (a short name,
 * a link); "" when it's neither. @param {string|string[]} full @param {string[]} names the instruction file names
 */
function followedLater(full, names) {
  for (const given of Array.isArray(full) ? full : approvalPaths(full)) {
    const parts = nameParts(given);
    if (parts.includes(PROJECT_FOLDER)) return PROJECT_FOLDER;
    const name = names.find((candidate) => candidate.toLowerCase() === parts[parts.length - 1]);
    if (name) return name;
  }
  return "";
}

/**
 * Normalize a Windows native realpath result (`\\?\UNC\...` -> `\\...`, `\\?\X:\...` -> `X:\...`),
 * returning "" for kernel/device/volume paths (e.g. `\Device\Mup\...`, `\\?\Volume{...}\...`) that
 * cannot be compared as DOS or UNC paths.
 * @param {string} name
 */
function normalizeRealPath(name) {
  if (process.platform !== "win32" || typeof name !== "string") return name;
  const extended = /^(?:\\\?\?\\|\\\\[?.]\\)(.*)$/s.exec(name);
  if (extended) {
    const rest = extended[1];
    if (/^UNC\\[^\\/:]+\\[^\\/:]+(?:\\.*)?$/i.test(rest)) return path.resolve("\\\\" + rest.slice(4));
    if (/^[a-z]:\\/i.test(rest)) return path.resolve(rest);
    return "";
  }
  if (/^[a-z]:\\/i.test(name) || /^\\\\[^\\/:]+\\[^\\/:]+(?:\\.*)?$/i.test(name)) return path.resolve(name);
  return "";
}

/**
 * A path with its links followed: the real path of the nearest part that exists, plus the rest (for a file
 * that isn't there yet). @param {string} full
 */
function realPath(full) {
  return resolvedPath(full);
}

/** @param {string} full @param {Map<string,string>} [homes] */
function resolvedPath(full, homes) {
  const rest = [];
  for (let at = path.resolve(full); ;) {
    try {
      const real = normalizeRealPath(fs.realpathSync.native(at));
      if (real) {
        if (homes) {
          if (!rest.length) homes.set(full, real);
          else homes.set("__native__", real);
        }
        return path.join(real, ...rest.reverse());
      }
    } catch { /* not there yet */ }
    const up = path.dirname(at);
    if (up === at) return path.resolve(full);
    rest.push(path.basename(at));
    at = up;
  }
}

/** Async counterpart of `realPath`. @param {string} full */
function realPathAsync(full, /** @type {AbortSignal|undefined} */ signal = undefined) {
  return resolvedPathAsync(full, undefined, signal);
}

/** Async counterpart of `resolvedPath`. @param {string} full @param {Map<string,string>} [homes] */
async function resolvedPathAsync(full, homes, /** @type {AbortSignal|undefined} */ signal = undefined) {
  const rest = [];
  for (let at = path.resolve(full); ;) {
    signal?.throwIfAborted();
    try {
      const real = normalizeRealPath(await fs.promises.realpath(at));
      if (real) {
        if (homes) {
          if (!rest.length) homes.set(full, real);
          else homes.set("__native__", real);
        }
        return path.join(real, ...rest.reverse());
      }
    } catch { /* not there yet */ }
    const up = path.dirname(at);
    if (up === at) return path.resolve(full);
    rest.push(path.basename(at));
    at = up;
  }
}

/** Async counterpart of `networkLink`, checking path components strictly top-to-bottom so unchecked links are never traversed.
 * @param {string} full @param {string[]} folders @param {Map<string, any>} [walks]
 * @param {AbortSignal} [signal] @param {Map<string, string>} [reals]
 * @param {Map<string, any>} [plainCache] @param {{leafSize?: number, plainInside?: boolean}} [meta] */
async function networkLinkAsync(full, folders, walks, signal = undefined, reals = undefined, plainCache = undefined, meta = undefined) {
  /** @type {string[] | null} */
  let shares = null;
  /** @type {Map<string, boolean>} */
  const mappedHomeCache = new Map();
  const allowedShares = async () => {
    if (shares) return shares;
    const out = [];
    for (const folder of folders) {
      if (isNetwork(folder)) out.push(folder);
      else if (process.platform === "win32" && /^[a-z]:\\/i.test(path.resolve(folder))) {
        let real = reals?.get(folder);
        if (real === undefined) {
          real = await realPathAsync(folder, signal);
          reals?.set(folder, real);
        }
        if (isNetwork(real)) out.push(real);
      }
    }
    return (shares = out);
  };
  const isMappedOrNetworkHome = async (/** @type {string} */ dir) => {
    const home = folders.filter((folder) => within(dir, folder)).sort((a, b) => b.length - a.length)[0];
    if (!home) return false;
    let flag = mappedHomeCache.get(home);
    if (flag !== undefined) return flag;
    if (isNetwork(home)) {
      flag = true;
    } else if (process.platform === "win32" && /^[a-z]:\\/i.test(path.resolve(home))) {
      const homes = new Map();
      const real = await resolvedPathAsync(home, homes, signal);
      if (reals && !reals.has(home)) reals.set(home, real);
      flag = isNetwork(real) || !homes.has(home);
    } else {
      flag = false;
    }
    mappedHomeCache.set(home, flag);
    return flag;
  };
  /** @type {{parts: Map<string, Promise<number | string>>, plain: Map<string, Set<string> | null>} | null} */
  let memo = null;
  if (walks) {
    const key = folders.join("\n");
    memo = walks.get(key) ?? null;
    if (!memo) walks.set(key, memo = { parts: new Map(), plain: new Map() });
  }
  const now = Date.now();
  /** @param {string} dir @param {boolean} cacheable @param {boolean} isLeaf @returns {Promise<number | string>} */
  const look = async (dir, cacheable, isLeaf) => {
    let st;
    signal?.throwIfAborted();
    try { st = await fs.promises.lstat(dir, { bigint: true }); } catch (err) {
      if (cacheable && plainCache) plainCache.delete(dir.toLowerCase());
      return /** @type {any} */ (err)?.code === "ENOENT" ? PART.missing : PART.unknown;
    }
    if (!st.isSymbolicLink()) {
      if (isLeaf && meta && st.isFile?.() && (typeof st.size === "number" || typeof st.size === "bigint")) meta.leafSize = Number(st.size);
      if (cacheable && plainCache && st.isDirectory?.()) {
        if (plainCache.size > 512) plainCache.clear();
        plainCache.set(dir.toLowerCase(), { at: now, dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs });
      }
      return PART.plain;
    }
    if (plainCache) plainCache.delete(dir.toLowerCase());
    let target;
    signal?.throwIfAborted();
    try { target = linkTarget(path.dirname(dir), await fs.promises.readlink(dir)); } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      if (process.platform === "win32" && (code === "EINVAL" || code === "ENOTSUP") && await isMappedOrNetworkHome(dir)) {
        return PART.volume;
      }
      return PART.refused;
    }
    if (target === "") return PART.volume;
    if (target === null) return PART.refused;
    if (isNetwork(target) && !(await allowedShares()).some((share) => within(target, share))) return PART.refused;
    return target;
  };
  /** @param {string} dir @param {boolean} cacheable @param {boolean} isLeaf @returns {Promise<number | string>} */
  const seen = async (dir, cacheable, isLeaf) => {
    if (cacheable && plainCache) {
      const cached = plainCache.get(dir.toLowerCase());
      if (cached && now - cached.at < PATH_CACHE_TTL_MS) return PART.plain;
    }
    if (!memo || isLeaf) return look(dir, cacheable, isLeaf);
    let pending = memo.parts.get(dir);
    if (!pending) {
      pending = look(dir, cacheable, false);
      memo.parts.set(dir, pending);
    }
    return pending;
  };
  for (let at = path.resolve(full), hops = 0; ;) {
    const home = folders.filter((folder) => within(at, folder)).map((folder) => path.resolve(folder))
      .sort((a, b) => b.length - a.length)[0];
    let dir = home ?? path.parse(at).root;
    const parts = at.slice(dir.length).split(/[\\/]/).filter(Boolean);
    let next = "";
    for (let i = 0; i < parts.length && !next; i++) {
      dir = path.join(dir, parts[i]);
      const isLeaf = hops === 0 && i === parts.length - 1;
      const cacheable = !!home && i < parts.length - 1;
      const kind = await seen(dir, cacheable, isLeaf);
      if (kind === PART.plain) continue;
      if (kind === PART.unknown || kind === PART.missing || kind === PART.volume) return false;
      if (kind === PART.refused || ++hops > 40) return true;
      next = path.join(/** @type {string} */ (kind), ...parts.slice(i + 1));
    }
    if (!next) {
      if (meta && hops === 0 && home && parts.length > 0 && typeof meta.leafSize === "number") meta.plainInside = true;
      return false;
    }
    at = next;
  }
}

/** What one part of a path is, read on this PC (or the target of a link that may be followed). */
const PART = { plain: 0, missing: 1, unknown: 2, refused: 3, volume: 4 };

/**
 * Whether a path's links lead to a network path, read on this PC (lstat and readlink never open a link's target), so
 * nothing on the way reaches another server. Parts at or above the nearest of `folders` (the folders you set up) are
 * yours and aren't looked at; a network target counts only outside those of them written as network paths (or mapped
 * drives resolving to that network share). A link that can't be read, or too many links, count too: where following
 * them would lead can't be told (except Windows DFS/SMB reparse points throwing EINVAL/ENOTSUP strictly inside an
 * already mapped/network root).
 *
 * `walks` is one problems() call's memo, never kept past it: each part is looked at once for all the files below it,
 * and a file's own entry is told by its folder's listing, read once. It changes how often a part is looked at, never
 * what comes of it: a part that couldn't be looked at isn't known to be a link, as without it, and the real path decides.
 * A Set instead covers only plain ancestors during one synchronous group of reads. Never list an entire folder
 * to check a handful of files, or remember a link, missing entry or error for another read.
 * @param {string} full @param {string[]} folders @param {Map<string, any>|Set<string>} [walks] @param {Map<string, string>} [reals]
 * @param {Map<string, any>} [plainCache] @param {{leafSize?: number, plainInside?: boolean}} [meta]
 */
function networkLink(full, folders, walks, reals, plainCache = undefined, meta = undefined) {
  /** @type {string[] | null} */
  let shares = null;
  /** @type {Map<string, boolean>} */
  const mappedHomeCache = new Map();
  const allowedShares = () => {
    if (shares) return shares;
    const out = [];
    for (const folder of folders) {
      if (isNetwork(folder)) out.push(folder);
      else if (process.platform === "win32" && /^[a-z]:\\/i.test(path.resolve(folder))) {
        let real = reals?.get(folder);
        if (real === undefined) {
          real = realPath(folder);
          reals?.set(folder, real);
        }
        if (isNetwork(real)) out.push(real);
      }
    }
    return (shares = out);
  };
  const isMappedOrNetworkHome = (/** @type {string} */ dir) => {
    const home = folders.filter((folder) => within(dir, folder)).sort((a, b) => b.length - a.length)[0];
    if (!home) return false;
    let flag = mappedHomeCache.get(home);
    if (flag !== undefined) return flag;
    if (isNetwork(home)) {
      flag = true;
    } else if (process.platform === "win32" && /^[a-z]:\\/i.test(path.resolve(home))) {
      const homes = new Map();
      const real = resolvedPath(home, homes);
      if (reals && !reals.has(home)) reals.set(home, real);
      flag = isNetwork(real) || !homes.has(home);
    } else {
      flag = false;
    }
    mappedHomeCache.set(home, flag);
    return flag;
  };
  /** @type {{parts: Map<string, number | string>, plain: Map<string, Set<string> | null>} | null} */
  let memo = null;
  if (walks instanceof Map) {
    const key = folders.join("\n");
    memo = walks.get(key) ?? null;
    if (!memo) walks.set(key, memo = { parts: new Map(), plain: new Map() });
  }
  const now = Date.now();
  /** @param {string} dir @param {boolean} cacheable @param {boolean} isLeaf @returns {number | string} */
  const look = (dir, cacheable, isLeaf) => {
    let st;
    try { st = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false }); } catch {
      if (cacheable && plainCache) plainCache.delete(dir.toLowerCase());
      return PART.unknown;
    }
    if (!st) {
      if (cacheable && plainCache) plainCache.delete(dir.toLowerCase());
      return PART.missing;
    }
    if (!st.isSymbolicLink()) {
      if (isLeaf && meta && st.isFile?.() && (typeof st.size === "number" || typeof st.size === "bigint")) meta.leafSize = Number(st.size);
      if (cacheable && plainCache && st.isDirectory?.()) {
        if (plainCache.size > 512) plainCache.clear();
        plainCache.set(dir.toLowerCase(), { at: now, dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs });
      }
      return PART.plain;
    }
    if (plainCache) plainCache.delete(dir.toLowerCase());
    let target;
    try { target = linkTarget(path.dirname(dir), fs.readlinkSync(dir)); } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      if (process.platform === "win32" && (code === "EINVAL" || code === "ENOTSUP") && isMappedOrNetworkHome(dir)) {
        return PART.volume;
      }
      return PART.refused;
    }
    if (target === "") return PART.volume;
    if (target === null) return PART.refused;
    if (isNetwork(target) && !allowedShares().some((share) => within(target, share))) return PART.refused;
    return target;
  };
  /** @param {string} dir @param {boolean} last @param {boolean} cacheable @param {boolean} isLeaf @returns {number | string} */
  const seen = (dir, last, cacheable, isLeaf) => {
    if (cacheable && plainCache) {
      const cached = plainCache.get(dir.toLowerCase());
      if (cached && now - cached.at < PATH_CACHE_TTL_MS) return PART.plain;
    }
    if (!last && walks instanceof Set) {
      if (walks.has(dir)) return PART.plain;
      const kind = look(dir, cacheable, false);
      if (kind === PART.plain) walks.add(dir);
      return kind;
    }
    if (!memo) return look(dir, cacheable, isLeaf);
    if (last) {
      // The folder's own entries: any reparse point is listed as a link, so a name listed as written as a plain file
      // or folder isn't one. Any other name is looked at itself: a link, an entry listed with no type (as some file
      // systems list every entry on POSIX), a folder that can't be listed, and a name Windows finds that the listing
      // doesn't give as written (a short 8.3 name, a trailing dot or space, another case or normal form).
      const folder = path.dirname(dir);
      let plain = memo.plain.get(folder);
      if (plain === undefined) {
        try {
          plain = new Set(fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() || entry.isDirectory())
            .map((entry) => entry.name));
        } catch { plain = null; }
        memo.plain.set(folder, plain);
      }
      if (plain?.has(path.basename(dir))) return PART.plain;
    }
    let kind = memo.parts.get(dir);
    if (kind === undefined) memo.parts.set(dir, kind = look(dir, cacheable, isLeaf));
    return kind;
  };
  for (let at = path.resolve(full), hops = 0; ;) {
    const home = folders.filter((folder) => within(at, folder)).map((folder) => path.resolve(folder))
      .sort((a, b) => b.length - a.length)[0];
    let dir = home ?? path.parse(at).root;
    const parts = at.slice(dir.length).split(/[\\/]/).filter(Boolean);
    let next = "";
    for (let i = 0; i < parts.length && !next; i++) {
      dir = path.join(dir, parts[i]);
      const last = i === parts.length - 1;
      const isLeaf = hops === 0 && last;
      const cacheable = !!home && !last;
      const kind = seen(dir, last, cacheable, isLeaf);
      if (kind === PART.plain) continue;
      if (kind === PART.unknown || kind === PART.missing || kind === PART.volume) return false;
      if (kind === PART.refused || ++hops > 40) return true;
      next = path.join(/** @type {string} */ (kind), ...parts.slice(i + 1));
    }
    if (!next) {
      if (meta && hops === 0 && home && parts.length > 0 && typeof meta.leafSize === "number") meta.plainInside = true;
      return false;
    }
    at = next;
  }
}

/**
 * Where a link's text leads from its folder, with Windows' namespace prefixes read: \??\UNC\, \\?\UNC\ and \\.\UNC\ start
 * network paths (given back as \\server\share), and before a drive letter they start local paths. "" for a volume of
 * this PC (\\?\Volume{…}\), which only its real path can follow; null for any other namespace path (a device, the
 * network redirector's), where it leads can't be told. @param {string} from @param {string} text
 * @returns {string | null}
 */
function linkTarget(from, text) {
  const named = /^(?:\\\?\?\\|\\\\[?.]\\)(.*)$/s.exec(text);
  if (!named) return path.resolve(from, text);
  const rest = named[1];
  if (/^UNC\\/i.test(rest)) return "\\\\" + rest.slice(4);
  if (/^[a-z]:\\/i.test(rest)) return path.resolve(rest);
  return /^Volume\{[0-9a-f-]+\}(?:\\|$)/i.test(rest) ? "" : null;
}

/**
 * Whether an instruction file (AGENTS.md) really is the workspace's own: a file, there, whose real path (links followed)
 * is inside the folder's. A repository can carry a symbolic link by that name pointing anywhere on the disk; following it
 * would send that file to the model as "instructions", with no approval asked. @param {string} full @param {string} folder
 */
function ownFile(full, folder, /** @type {string|undefined} */ home = undefined) {
  try { return fs.statSync(full).isFile() && within(realPath(full), home ?? realPath(folder)); } catch { return false; }
}

/** Async counterpart of `ownFile` for non-blocking prompt construction on slow shares.
 * @param {string} full @param {string} folder @param {string} [home] */
async function ownFileAsync(full, folder, home = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
  try {
    const st = await fs.promises.stat(full);
    if (!st.isFile()) return false;
    return within(await realPathAsync(full, signal), home ?? await realPathAsync(folder, signal));
  } catch { return false; }
}

/** Candidate ancestor instruction files for `workerVersion` (nearest first, matching `folderRules` order).
 * @param {string} full @param {string} root @param {string[]} names */
function workerRuleCandidates(full, root, names) {
  /** @type {string[]} */
  const out = [];
  let folder = path.dirname(full);
  const inRoot = (root.endsWith(path.sep) ? root : root + path.sep).toLowerCase();
  while (folder.length > inRoot.length && folder.toLowerCase().startsWith(inRoot)) {
    for (const name of names) out.push(path.join(folder, name));
    const up = path.dirname(folder);
    if (up === folder) break;
    folder = up;
  }
  return out;
}

/** The instruction file names from the settings (plain names only). */
function ruleNames() {
  return plainNames(solderSettings().get("instructionFiles", ["AGENTS.md"]));
}

/**
 * The folder rules for a path in a workspace folder: the instruction files of each folder from the path's own up to
 * the workspace folder, not including it (its own are in the system prompt). Nearest first. A folder's own file only
 * (ownFile): a link by that name to elsewhere isn't used. The path itself needn't exist (a new file).
 * @param {string} full @param {string} root @param {string[]} names @param {Set<string>} [checked] ancestors already collected for this result
 * @param {Set<string>} [seen] rules already delivered to this chat (reads only)
 * @returns {{key: string, file: string, shown: string}[]}
 */
function folderRules(full, root, names, checked, seen) {
  return ruleCandidates(full, root, names, checked, seen).filter(rule => ownFile(rule.file, root));
}

/** @param {string} full @param {string} root @param {string[]} names @param {Set<string>} [checked] @param {Set<string>} [seen] */
function ruleCandidates(full, root, names, checked, seen) {
  /** @type {{key: string, file: string, shown: string}[]} */
  const out = [];
  let folder = path.dirname(full);
  // A drive root (Z:\) already ends in its separator; the root folder itself is never walked (its own is read already).
  const inRoot = (root.endsWith(path.sep) ? root : root + path.sep).toLowerCase();
  while (folder.length > inRoot.length && folder.toLowerCase().startsWith(inRoot)) {
    if (checked?.has(folder)) break;
    checked?.add(folder);
    for (const name of names) {
      const file = path.join(folder, name);
      if (seen?.has(file.toLowerCase())) continue;
      out.push({ key: file.toLowerCase(), file, shown: path.relative(root, file).split(path.sep).join("/") });
    }
    const up = path.dirname(folder);
    if (up === folder) break;
    folder = up;
  }
  return out;
}

/**
 * Rules given during a reply that's still running, by that reply's message: its calls were written before the model
 * saw them. Kept in memory only: once the reply is over, everything the chat was given counts as seen.
 * @type {WeakMap<object, Set<string>>}
 */
const GIVEN_IN_REPLY = new WeakMap();

/** The reply being run: the chat's last message from the model. @param {any} chat @returns {object | null} */
function currentReply(chat) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]?.role === "assistant") return messages[index];
  return null;
}

/** @param {string} file */
function ruleText(file) {
  try { return fs.readFileSync(file, "utf8").slice(0, 20_000).trim(); } catch { return ""; }
}

/** Async counterpart of `ruleText` so folder rules never block the Extension Host over slow shares. @param {string} file */
async function ruleTextAsync(file) {
  try { return (await fs.promises.readFile(file, "utf8")).slice(0, 20_000).trim(); } catch { return ""; }
}

/**
 * Of these folder rules, gives the chat those it hasn't been given (read now, up to `max` with text, and marked given in
 * `chat.agentsSeen`), and says which were given in the reply now running (`pending`). The record is the chat's: what it
 * says was given counts as given, even after compaction summarised the text away.
 * @param {{key: string, file: string, shown: string, text?:string}[]} rules @param {any} chat @param {number} [max]
 * @returns {{notes: string, fresh: string[], pending: string[]}}
 */
function giveRules(rules, chat, max = Infinity) {
  chat.agentsSeen = Array.isArray(chat.agentsSeen) ? chat.agentsSeen : [];
  const reply = currentReply(chat);
  const inReply = reply ? GIVEN_IN_REPLY.get(reply) : undefined;
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} */
  const fresh = [];
  /** @type {string[]} */
  const pending = [];
  for (const rule of rules) {
    if (chat.agentsSeen.includes(rule.key)) {
      if (inReply?.has(rule.key)) pending.push(rule.shown);
      continue;
    }
    if (fresh.length >= max) continue;
    const text = rule.text ?? ruleText(rule.file);
    chat.agentsSeen.push(rule.key);
    if (!text) continue;
    notes.push(RESULTS.folderAgents(rule.shown, text));
    fresh.push(rule.shown);
    if (reply) {
      if (!GIVEN_IN_REPLY.has(reply)) GIVEN_IN_REPLY.set(reply, new Set());
      /** @type {Set<string>} */ (GIVEN_IN_REPLY.get(reply)).add(rule.key);
    }
  }
  return { notes: notes.join("\n\n"), fresh, pending };
}

/**
 * The paths a search or symbols result names at the start of its lines ("path:12:text", "path (3)", "path 4–9:",
 * "path (lines 3–9):"), in order, once each. Some may be nothing of the kind: the caller checks each is a file.
 * @param {string} output @returns {string[]}
 */
function namedPaths(output) {
  /** @type {string[]} */
  const out = [];
  for (const line of output.split("\n").slice(0, 2000)) {
    if (!line || /^\s/.test(line)) continue; // indented lines (e.g. nested outline symbols) are never paths
    const direct = /^(.+?):\d+[:\s]/.exec(line) || /^(.+?):\s+[\d,]+ lines?\./.exec(line) || /^(.+?) \(lines \d+–\d+\):$/.exec(line)
      || /^(.+?) \(\d+\)$/.exec(line);
    let found = direct?.[1].trim() || "";
    if (!found) {
      const spaced = /^(.+?) \d+(?:–\d+)?:?(?: \(|$)/.exec(line);
      const cand = spaced?.[1].trim() || "";
      // Reject outline symbol lines like "function Get-Greeting 1–4" (space without a path separator).
      if (cand && (!/\s/.test(cand) || /[\\/]/.test(cand))) found = cand;
    }
    if (found && !/^\d+\t/.test(found) && !out.includes(found)) out.push(found);
  }
  return out;
}

/** The instruction file names that are plain names (no folders, no ..), so a setting can't point outside. @param {unknown} names */
function plainNames(names) {
  return (Array.isArray(names) ? names : []).filter((name) => typeof name === "string" && /^[^\\/:]+$/.test(name) && name !== "." && name !== "..");
}

/** A diff with each run of signature lines (base64 after a comment mark) as one line. @param {string} diff */
function withoutSignatureLines(diff) {
  // Not keyed on the begin line: a hunk deep inside a re-signed block doesn't show it.
  const lines = diff.split("\n");
  const out = [];
  for (let index = 0; index < lines.length;) {
    let run = index;
    while (run < lines.length && SIGNATURE_LINE.test(lines[run]) && lines[run][0] === lines[index][0]) run++;
    if (run - index >= 4) { out.push(lines[index][0] + RESULTS.signatureInDiff(run - index)); index = run; }
    else { out.push(lines[index]); index++; }
  }
  return out.join("\n");
}
const SIGNATURE_LINE = /^[ +-]\s*(?:(?:#|''|\/\/)\s+[A-Za-z0-9+/=]{16,}|<!--\s*[A-Za-z0-9+/=]{16,}\s*-->)\s*$/;

/**
 * New text, written as an existing file was: the same byte-order mark and encoding (UTF-8, UTF-8 with BOM, UTF-16 LE
 * or BE, or legacy Windows-1252 when the new text fits in it), and its line endings when it used CRLF throughout.
 * @param {Buffer} raw the file as it was
 * @param {string | null} previous its text @param {string} text the new text @returns {Buffer}
 */
function encodedLike(raw, previous, text) {
  const crlf = typeof previous === "string" && previous.includes("\r\n") && !/(^|[^\r])\n/.test(previous);
  const body = crlf ? text.replace(/\r?\n/g, "\r\n") : text;
  if (raw[0] === 0xff && raw[1] === 0xfe) return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, "utf16le")]);
  if (raw[0] === 0xfe && raw[1] === 0xff) {
    const le = Buffer.from(body, "utf16le");
    for (let i = 0; i + 1 < le.length; i += 2) { const b = le[i]; le[i] = le[i + 1]; le[i + 1] = b; }
    return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
  }
  const bom = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  if (!bom && isWindows1252(raw)) {
    const cp = encodeWindows1252(body);
    if (cp !== null) return cp;
  }
  return Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(body, "utf8")]);
}

/** A network path (\\server\share or //server/share). @param {string} full */
function isNetwork(full) {
  return /^(\\\\|\/\/)/.test(full);
}

/** @param {string} candidate @param {string} root */
function editorWithin(candidate, root) {
  const rel = path.relative(root, candidate);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

/** A case variant is only safe if Windows actually resolved both names to
 * the same file. Keep distinct aliases and case-sensitive directories apart.
 * @param {string} candidate @param {string} full */
function sameEditorPath(candidate, full) {
  const a = path.resolve(candidate), b = path.resolve(full);
  if (a === b) return true;
  if (process.platform !== "win32") return false;
  if (/^[a-z]:\\/i.test(a) && a[0].toLowerCase() === b[0].toLowerCase() && a.slice(1) === b.slice(1)) return true;
  if (a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true });
    if (x.ino === 0n || y.ino === 0n) return x.size === y.size && x.mtimeNs === y.mtimeNs;
    return x.ino === y.ino && x.dev === y.dev;
  } catch { return false; }
}

/** @param {string} full @param {string} folder */
function within(full, folder) {
  const a = path.resolve(full).toLowerCase();
  const b = path.resolve(folder).toLowerCase();
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** How many files and bytes a folder holds (counting stops at a limit). @param {string} folder */
function measure(folder) {
  let files = 0;
  let bytes = 0;
  const stack = [folder];
  while (stack.length && files <= MAX_REMOVE_BACKUP_FILES * 5) {
    const current = /** @type {string} */ (stack.pop());
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        files += 1;
        try { bytes += fs.statSync(full).size; } catch { /* gone */ }
      }
    }
  }
  return { files, bytes };
}

/** A bare pattern like *.json matches anywhere, as people mean it. @param {string} glob */
/**
 * A search's pattern as a regular expression, as ripgrep reads it: fixed text unless `regex`, and case-insensitive
 * unless asked, or (smart case) the query has a capital. @param {string} query @param {boolean} regex @param {boolean} caseSensitive
 */
function searchPattern(query, regex, caseSensitive) {
  const flags = caseSensitive || /[A-Z]/.test(query) ? "g" : "gi";
  try { return new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags); } catch { return null; }
}

/** A long line as the text around its first few matches: "…before MATCH after… | …". @param {string} line @param {RegExp} pattern */
function around(line, pattern) {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
  const pieces = [];
  for (const match of line.matchAll(global)) {
    if (!match[0]) break;
    const start = Math.max(0, (match.index ?? 0) - AROUND_MATCH);
    const end = Math.min(line.length, (match.index ?? 0) + match[0].length + AROUND_MATCH);
    pieces.push((start > 0 ? "…" : "") + line.slice(start, end).trim() + (end < line.length ? "…" : ""));
    if (pieces.length >= MATCHES_A_LINE) break;
  }
  return pieces.length ? pieces.join(" | ") : line.slice(0, 300);
}

/**
 * ripgrep shows a long line's first columns only, where the match usually isn't (minified code): those lines again,
 * as the text around each match, read from the file. @param {string[]} lines "path:line:text" @param {string} root
 * @param {string} query @param {boolean} regex @param {boolean} caseSensitive
 */
function aroundLongMatches(lines, root, query, regex, caseSensitive) {
  // A model's regular expression is never run in JavaScript on a long line: ripgrep's engine is linear, JavaScript's
  // can backtrack for hours on a pattern like (a+)+b, with no way to stop it. Plain text is safe to look for.
  const lineQuery = !regex && query.includes("\n")
    ? (query.split(/\r?\n/).find((part) => part.length > 0) ?? query)
    : query;
  const pattern = regex ? null : searchPattern(lineQuery, regex, caseSensitive);
  if (!pattern) return lines.map((line) => line.replace(RG_OMITTED, "…"));
  /** @type {Map<string, string[] | null>} */
  const files = new Map();
  return lines.map((line) => {
    if (!line.endsWith(RG_OMITTED)) return line;
    const found = /^(.+?):(\d+):/.exec(line);
    if (!found) return line.replace(RG_OMITTED, "…");
    const [head, file, number] = found;
    if (!files.has(file)) {
      try { files.set(file, fs.readFileSync(path.resolve(root, file), "utf8").split(/\r\n|\r|\n/)); } catch { files.set(file, null); }
    }
    const text = files.get(file)?.[Number(number) - 1];
    return text === undefined ? line.replace(RG_OMITTED, "…") : head + around(text, pattern);
  });
}

/** A glob that matches regardless of case: each letter as [xX] (outside a [...] class). @param {string} glob */
function caseless(glob) {
  let out = "";
  let inClass = false;
  for (const char of glob) {
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    out += !inClass && /[a-z]/i.test(char) && char.toLowerCase() !== char.toUpperCase() ? `[${char.toLowerCase()}${char.toUpperCase()}]` : char;
  }
  return out;
}

/** A glob as a regular expression over "/"-separated relative paths, regardless of case: ** * ? [..] {a,b}. @param {string} glob */
function globPattern(glob) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      out += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (char === "*") out += "[^/]*";
    else if (char === "?") out += "[^/]";
    else if (char === "[") { const end = glob.indexOf("]", i); if (end < 0) { out += "\\["; continue; } out += "[" + glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]"; i = end; }
    else if (char === "{") { depth++; out += "(?:"; }
    else if (char === "}" && depth) { depth--; out += ")"; }
    else if (char === "," && depth) out += "|";
    else out += char.replace(/[.+^$()|\\]/g, "\\$&");
  }
  // A { left open (**/*.{ts,tsx) is closed, so the pattern always reads.
  return new RegExp("^" + out + ")".repeat(depth) + "$", "i");
}

/** Folders a direct walk never goes into. */
const WALK_SKIP = new Set([".git", "node_modules", "$recycle.bin", "system volume information"]);

/** @typedef {{base:string, pattern:RegExp, directory:boolean, allow:boolean}} IgnoreRule */

/** Git patterns are relative to the directory containing the ignore file.
 * Patterns without a slash match names at any depth. Last match wins.
 * @param {string} text @param {string} base @returns {IgnoreRule[]} */
function ignoreRules(text, base) {
  const rules = [];
  for (let line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    line = line.replace(/(?<!\\) +$/, "");
    if (!line || line.startsWith("#")) continue;
    const allow = line.startsWith("!");
    if (allow) line = line.slice(1);
    const directory = line.endsWith("/");
    if (directory) line = line.slice(0, -1);
    if (!line) continue;
    const glob = line.includes("/") ? line.replace(/^\//, "") : "**/" + line;
    // Braces are literal in ignore files. Quote escaped glob characters.
    const literal = glob.replace(/\\(.)|[{}]/g, (match, escaped) => "[" + (escaped || match) + "]");
    rules.push({ base, pattern: globPattern(literal), directory, allow });
  }
  return rules;
}

/** Direct fallback when editor search comes back empty. Read a small batch
 * of sibling directories concurrently, without following links, and apply
 * exclusions before descending. Ancestors of a pinned folder still count.
 * @param {string} root @param {RegExp} pattern @param {number} max
 * @param {{signal?:AbortSignal, home?:string, exclude?:Record<string,boolean|{when:string}>, dirs?:Set<string>, glob?:string, alsoFolder?:boolean}} [options] */
async function walkFiles(root, pattern, max, { signal, home = root, exclude = {}, dirs, glob = "", alsoFolder = false } = {}) {
  // Follow literal components from the root, still reading each ancestor's exclusions.
  const prefix = [];
  for (const part of glob.split("/")) {
    if (!part || part === "." || part === ".." || /[*?[\]{}]/.test(part)) break;
    prefix.push(part.toLowerCase());
  }
  const exact = alsoFolder ? globPattern(glob) : null;
  const nested = [];
  const excludes = Object.entries(exclude).filter(([, value]) => value).map(([glob, value]) =>
    ({ pattern: globPattern(glob), when: typeof value === "object" ? value.when : "" }));
  const until = Date.now() + 10_000;
  const found = [];
  let entries = 0;
  const check = () => {
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    if (entries > 50_000 || Date.now() > until) throw new ToolError(RESULTS.walkLimit);
  };
  /** @type {{folder:string, rules:IgnoreRule[]}[]} */
  const stack = [{ folder: home, rules: [] }];
  while (stack.length && found.length < max) {
    check();
    const batch = await Promise.all(stack.splice(-4).map(async ({ folder, rules }) => {
      const list = await fs.promises.readdir(folder, { withFileTypes: true });
      check();
      const ignore = list.find(e => e.isFile() && e.name.toLowerCase() === ".gitignore");
      if (ignore) {
        const text = await fs.promises.readFile(path.join(folder, ignore.name), { encoding: "utf8", signal });
        rules = rules.concat(ignoreRules(text, folder));
      }
      return { folder, rules, list };
    })).catch(error => {
      if (error instanceof ToolError) throw error;
      throw new ToolError(signal?.aborted ? RESULTS.stopped : RESULTS.walkFailed);
    });
    for (const { folder, rules, list } of batch) {
      check();
      const above = !within(folder, root);
      const localDir = !above && prefix.length ? path.relative(root, folder) : "";
      const next = !above && prefix[localDir ? localDir.split(path.sep).length : 0];
      const siblings = excludes.some(e => e.when) ? new Set(list.map(e => e.name.toLowerCase())) : null;
      const patterns = rules.map(rule => {
        const dir = path.relative(rule.base, folder).split(path.sep).join("/");
        return { ...rule, prefix: dir ? dir + "/" : "" };
      });
      for (const entry of list) {
        const directory = entry.isDirectory();
        if (!directory && !entry.isFile()) continue;
        const full = path.join(folder, entry.name);
        if (above && !within(root, full)) continue;
        entries++;
        check();
        if (next && entry.name.toLowerCase() !== next) continue;
        if (directory && WALK_SKIP.has(entry.name.toLowerCase())) continue;
        const relative = path.relative(home, full).split(path.sep).join("/");
        if (excludes.some(e => e.pattern.test(relative) && (!e.when ||
          siblings?.has(e.when.replace("$(basename)", path.parse(entry.name).name).toLowerCase())))) continue;
        let ignored = false;
        for (const rule of patterns) {
          if ((!rule.directory || directory) && rule.pattern.test(rule.prefix + entry.name)) ignored = !rule.allow;
        }
        if (ignored) continue;
        if (directory && folder === root) dirs?.add(entry.name + "/");
        if (directory) stack.push({ folder: full, rules });
        else if (!above) {
          const local = path.relative(root, full).split(path.sep).join("/");
          if (!pattern.test(local)) continue;
          if (!exact || exact.test(local)) found.push(full);
          else if (nested.length < max) nested.push(full);
        }
        if (found.length >= max) break;
      }
      if (found.length >= max) break;
    }
  }
  return (found.length ? found : nested).sort();
}

/** Immutable identity map for user message objects so `_negRules` never reuses stale entries across history rewrites. @type {WeakMap<object, number>} */
const NEG_MSG_IDS = new WeakMap();
let negRuleSeq = 0;

/** Probe a candidate instruction file asynchronously; caches negative absence ONLY on definite ENOENT/ENOTDIR
 * (never on transient share errors like EIO, EBUSY, or EACCES).
 * @param {string} ruleFile @param {Set<string>|null} negSet @param {string} key */
function probeRuleFileAsync(ruleFile, negSet, key) {
  return fs.promises.stat(ruleFile).then(
    (st) => st.isFile(),
    (err) => {
      const code = /** @type {any} */ (err)?.code;
      if (negSet && (code === "ENOENT" || code === "ENOTDIR")) negSet.add(key);
      return false;
    },
  );
}

/** Verify that `dir` is genuinely contained within `root`. When native `realpath` confirms both `dir` and `root`,
 * compare their resolved real paths directly; if native `realpath` falls back lexically (e.g. `EINVAL` on a mapped
 * drive or reparse point), verify every segment from `root` to `dir` with fresh `lstat`, rejecting any symlink/junction.
 * @param {string} dir @param {string} root @param {string} realRoot @param {boolean} rootConfirmed @param {AbortSignal} [signal] */
async function verifyDirContained(dir, root, realRoot, rootConfirmed, signal) {
  if (!within(dir, root)) return false;
  if (path.resolve(dir).toLowerCase() === path.resolve(root).toLowerCase()) return !!realRoot;
  const confirmed = new Map();
  const real = await resolvedPathAsync(dir, confirmed, signal).catch(() => "");
  if (signal?.aborted) throw new ToolError(RESULTS.stopped);
  if (rootConfirmed && confirmed.has(dir)) {
    return !!real && within(real, realRoot);
  }
  // Native realpath did not confirm `dir` (lexical fallback after EINVAL/etc.): check every segment from `root`
  // down to `dir` with fresh lstat and reject any symbolic link / junction or non-directory.
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  /** @type {string[]} */
  const segs = [];
  let cur = path.resolve(root);
  for (const part of parts) {
    cur = path.join(cur, part);
    segs.push(cur);
  }
  try {
    const stats = await Promise.all(segs.map((seg) => fs.promises.lstat(seg, { bigint: true })));
    return stats.every((st) => !st.isSymbolicLink() && st.isDirectory());
  } catch {
    return false;
  }
}

/** Verify live containment of fallback `walkFiles` paths by resolving each unique matched parent directory
 * asynchronously (bounded concurrency, zero `readdir` double-walk) so mid-walk junction swaps cannot leak outside files,
 * even when native `realpath` throws `EINVAL` and falls back lexically.
 * @param {string} root @param {string[]} files @param {AbortSignal} [signal] @returns {Promise<{fsPath: string}[]>} */
async function verifyWalkedFiles(root, files, signal) {
  if (signal?.aborted) throw new ToolError(RESULTS.stopped);
  if (!files.length) return [];
  const rootMap = new Map();
  const realRoot = await resolvedPathAsync(root, rootMap, signal).catch(() => "");
  if (signal?.aborted) throw new ToolError(RESULTS.stopped);
  if (!realRoot) return [];
  const rootConfirmed = rootMap.has(root);
  const uniqueDirs = [...new Set(files.map((f) => path.dirname(f)))];
  /** @type {Map<string, boolean>} */
  const dirOk = new Map();
  for (let i = 0; i < uniqueDirs.length; i += 8) {
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    const batch = uniqueDirs.slice(i, i + 8);
    const ok = await Promise.all(batch.map((dir) => verifyDirContained(dir, root, realRoot, rootConfirmed, signal)));
    for (let j = 0; j < batch.length; j++) dirOk.set(batch[j], ok[j]);
  }
  if (signal?.aborted) throw new ToolError(RESULTS.stopped);
  return files.filter((f) => dirOk.get(path.dirname(f))).map((fsPath) => ({ fsPath }));
}

/**
 * The files whose real path stays in the folder, as ripgrep's and the walk's do: VS Code's file search follows links,
 * which can lead anywhere. Each folder's real path and its links are looked up once.
 * @param {string} root @param {{fsPath: string}[]} files @param {AbortSignal} [signal]
 */
async function filesWithin(root, files, signal) {
  if (signal?.aborted) throw new ToolError(RESULTS.stopped);
  if (!files.length) return [];
  const resolve = (/** @type {string} */ full) => realPathAsync(full, signal).catch(() => "");
  const realRoot = resolve(root);
  const requested = new Set(files.map(file => path.basename(file.fsPath)));
  // Only plain files seen by name can skip the individual link check.
  // A failed listing still permits files whose own real paths check out.
  const inspect = async (/** @type {string} */ dir) => {
    const [home, real, list] = await Promise.all([realRoot, dir === root ? realRoot : resolve(dir),
      fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])]);
    if (!within(real, home)) return null;
    return new Set(list.filter(entry => entry.isFile() && requested.has(entry.name)).map(entry => entry.name));
  };
  /** @type {Map<string, Promise<Set<string> | null>>} */
  const folders = new Map();
  const safe = [];
  for (let i = 0; i < files.length; i += 4) {
    if (signal?.aborted) throw new ToolError(RESULTS.stopped);
    const batch = files.slice(i, i + 4);
    const keep = await Promise.all(batch.map(async ({ fsPath }) => {
      const dir = path.dirname(fsPath);
      if (!within(dir, root)) return false;
      let info = folders.get(dir);
      if (!info) folders.set(dir, info = inspect(dir));
      const plain = await info;
      if (signal?.aborted) throw new ToolError(RESULTS.stopped);
      return plain && (plain.has(path.basename(fsPath)) || within(await resolve(fsPath), await realRoot));
    }));
    safe.push(...batch.filter((_, j) => keep[j]));
  }
  if (signal?.aborted) throw new ToolError(RESULTS.stopped);
  return safe;
}

function globOf(glob) {
  const clean = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return clean.includes("/") ? clean : "**/" + clean;
}

function toEol(/** @type {string} */ text, /** @type {string} */ eol) {
  return text.replace(/\r\n|\r|\n/g, eol);
}

function occurrences(/** @type {string} */ text, /** @type {string} */ part) {
  return positions(text, part).length;
}

function positions(/** @type {string} */ text, /** @type {string} */ part) {
  const found = [];
  if (!part) return found; // "" is everywhere, and looking for it would never move on
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) found.push(at);
  return found;
}

function lineOf(/** @type {string} */ text, /** @type {number} */ index) {
  return text.slice(0, index).split("\n").length;
}

/** 1-based line and column for character offset `index` in `text`. @param {string} text @param {number} index */
function lineColOf(text, index) {
  const before = text.slice(0, index);
  const lastNl = before.lastIndexOf("\n");
  return { line: before.split("\n").length, col: index - lastNl };
}

/** The same lines with only trailing spaces differing, found exactly once: [start, length] or null. */
/** Where old_text's lines match the file's, trailing spaces aside: the first line of each place (0-based). */
function looseHits(/** @type {string} */ text, /** @type {string} */ old, /** @type {string} */ eol) {
  const lines = text.split(eol);
  const want = old.split(eol).map((line) => line.trimEnd());
  const hits = [];
  for (let i = 0; i + want.length <= lines.length; i++) if (want.every((line, k) => lines[i + k].trimEnd() === line)) hits.push(i);
  return hits;
}

function looseMatch(/** @type {string} */ text, /** @type {string} */ old, /** @type {string} */ eol) {
  const lines = text.split(eol);
  const want = old.split(eol).map((line) => line.trimEnd());
  const hits = looseHits(text, old, eol);
  if (hits.length !== 1) return null;
  const hit = hits[0];
  const start = lines.slice(0, hit).reduce((sum, line) => sum + line.length + eol.length, 0);
  const length = lines.slice(hit, hit + want.length).join(eol).length;
  return [start, length];
}

/**
 * old_text wasn't there: the place in the file most of its lines point to, with the file's lines around it (so the
 * next try can copy them, with no read in between). Votes are weighted by line rarity (IDF tie-breaker so unique
 * lines beat boilerplate "}"), nearby same-region ties (e.g. a 1-line concurrent insert inside a block) merge into
 * one window, and 0-vote 1–2 line misses get a strict unambiguous token-overlap fallback. @returns {ToolError}
 */
function notFound(/** @type {string} */ shown, /** @type {string} */ text, /** @type {string} */ old, /** @type {string} */ eol) {
  const squash = (/** @type {string} */ line) => line.trim().replace(/\s+/g, " ");
  const lines = text.split(eol);
  const want = old.split(eol).map(squash);
  const counted = want.filter(Boolean).length;
  /** @type {Map<string, number[]>} */
  const where = new Map();
  lines.forEach((line, index) => {
    const key = squash(line);
    if (!key) return;
    const list = where.get(key);
    if (list) list.push(index); else where.set(key, [index]);
  });
  /** @type {Map<number, {count: number, weight: number}>} */
  const votes = new Map();
  want.forEach((line, k) => {
    if (!line) return;
    const hits = where.get(line) || [];
    const w = hits.length ? 1 / hits.length : 0;
    for (const index of hits) {
      const at = index - k;
      const cur = votes.get(at) || { count: 0, weight: 0 };
      cur.count++;
      cur.weight += w;
      votes.set(at, cur);
    }
  });
  /** @type {{at: number, count: number, weight: number}[]} */
  const ranked = [];
  for (const [at, v] of votes) {
    if (at <= -want.length || at >= lines.length) continue; // (a place starting above line 1: old_text has a wrong first line)
    ranked.push({ at, ...v });
  }
  ranked.sort((a, b) => b.count - a.count || b.weight - a.weight || a.at - b.at);
  const top = ranked[0];
  if (top) {
    const tied = ranked.filter((r) => r.count === top.count && Math.abs(r.weight - top.weight) < 1e-6);
    const span = tied[tied.length - 1].at - tied[0].at;
    const closeTie = tied.length > 1 && span <= Math.max(4, want.length);
    const minAt = closeTie ? tied[0].at : top.at;
    const maxAt = closeTie ? tied[tied.length - 1].at : top.at;
    // A nearby same-region tie (e.g. a 1-line concurrent insert splitting old_text across two adjacent offsets) merges into one window.
    const mergedCount = closeTie
      ? Math.min(counted, want.filter((line) => line && (where.get(line) || []).some((idx) => idx >= Math.max(0, minAt) && idx < maxAt + want.length)).length)
      : top.count;
    // One vote is enough when it comes from a line found just once in the file and long enough to mean something.
    const telling = top.count === 1 && tied.length === 1
      && want.some((line, k) => line.length >= 6 && where.get(line)?.length === 1 && where.get(line)?.[0] === top.at + k);
    if ((tied.length === 1 || closeTie) && (mergedCount >= Math.min(2, counted) || telling)) {
      const from = Math.max(0, minAt - 2);
      const to = Math.min(lines.length, Math.max(maxAt, 0) + want.length + 3, from + MISS_LINES);
      return new ToolError(RESULTS.notFound(shown, from + 1, to, mergedCount, counted), numbered(lines, from, to));
    }
  }
  // Zero exact-line hits: strict unambiguous token-overlap fallback for slight 1–2 line mismatches (e.g. an added inline comment).
  const tokenize = (/** @type {string} */ s) => [...new Set((s.toLowerCase().match(/[a-z0-9_$]+/g) || []))];
  const anchor = want.reduce((best, line, idx) => (line.length > best.line.length ? { line, idx } : best), { line: "", idx: 0 });
  const wantTokens = tokenize(anchor.line);
  if (wantTokens.length >= 3) {
    let bestScore = 0, secondScore = 0, bestIdx = -1;
    lines.forEach((raw, idx) => {
      const lineTokens = tokenize(raw);
      if (!lineTokens.length) return;
      const set = new Set(lineTokens);
      let shared = 0;
      for (const tok of wantTokens) if (set.has(tok)) shared++;
      const score = shared / Math.max(wantTokens.length, lineTokens.length);
      if (score > bestScore) { secondScore = bestScore; bestScore = score; bestIdx = idx; }
      else if (score > secondScore) secondScore = score;
    });
    if (bestIdx >= 0 && bestScore >= 0.6 && bestScore - secondScore >= 0.15) {
      const at = bestIdx - anchor.idx;
      const from = Math.max(0, at - 2);
      const to = Math.min(lines.length, Math.max(at, 0) + want.length + 3, from + MISS_LINES);
      return new ToolError(RESULTS.notFound(shown, from + 1, to, 1, counted), numbered(lines, from, to));
    }
  }
  // Unambiguous nearby anchor fallback for shorter or signature-changed misses so the model can self-correct without an extra read_file.
  // Skip generic language keywords and matches hidden past numbered()'s visible line truncation (300 chars).
  const GENERIC_TOKENS = new Set([
    "function", "const", "let", "var", "return", "if", "else", "class", "export", "import", "async", "await",
    "default", "public", "private", "protected", "static", "struct", "interface", "module", "require",
    "string", "number", "boolean", "object", "undefined", "def", "pub", "fn", "true", "false", "null",
    "this", "self", "from", "switch", "while", "throw", "catch",
  ]);
  const firstLine = want.find((l) => l.length >= 4) || anchor.line;
  const meaningfulTokens = tokenize(firstLine).filter((tok) => !GENERIC_TOKENS.has(tok));
  const distinctTok = meaningfulTokens.filter((tok) => tok.length >= 6).sort((a, b) => b.length - a.length)[0];
  const hasMeaningfulSub = firstLine.length >= 6 && meaningfulTokens.some((tok) => tok.length >= 4);
  if (hasMeaningfulSub || distinctTok) {
    const firstIdx = want.indexOf(firstLine);
    const visible = (/** @type {string} */ raw) => raw.length > 300 ? raw.slice(0, 300) : raw;
    const subHits = hasMeaningfulSub
      ? lines.map((raw, idx) => squash(visible(raw)).includes(firstLine) ? idx : -1).filter((idx) => idx >= 0)
      : [];
    const tokHits = subHits.length === 1 ? subHits
      : distinctTok ? lines.map((raw, idx) => tokenize(visible(raw)).includes(distinctTok) ? idx : -1).filter((idx) => idx >= 0)
      : [];
    if (tokHits.length === 1) {
      const at = tokHits[0] - Math.max(0, firstIdx);
      const from = Math.max(0, at - 4);
      const to = Math.min(lines.length, Math.max(at, 0) + Math.max(want.length, 10) + 4, from + 20);
      return new ToolError(RESULTS.notFound(shown, from + 1, to, 1, counted), numbered(lines, from, to));
    }
  }
  return new ToolError(RESULTS.notFound(shown, 0, 0, 0, 0));
}

/**
 * Where old_text goes: exactly (once), then forgiving trailing spaces, then a uniform indentation shift (new_text
 * shifted the same way). A trailing line break on old_text doesn't stop the forgiving matches. Null when none fits.
 * @returns {{start: number, length: number, replaced: string, note: string} | null}
 */
function locate(/** @type {string} */ shown, /** @type {string} */ text, /** @type {string} */ old, /** @type {string} */ replacement, /** @type {string} */ eol) {
  const count = occurrences(text, old);
  if (count === 1) return { start: text.indexOf(old), length: old.length, replaced: replacement, note: "" };
  if (count > 1) {
    const hits = positions(text, old).map((index) => lineColOf(text, index));
    /** @type {Map<number, number[]>} */
    const byLine = new Map();
    for (const { line, col } of hits) {
      const cols = byLine.get(line);
      if (cols) cols.push(col); else byLine.set(line, [col]);
    }
    const uniqueLines = [...byLine.keys()];
    const places = uniqueLines.slice(0, 10).map((line) => {
      const cols = /** @type {number[]} */ (byLine.get(line));
      if (cols.length <= 1) return line;
      const shownCols = cols.slice(0, 10).join(", ") + (cols.length > 10 ? ", …" : "");
      return `${line} (columns ${shownCols})`;
    });
    throw new ToolError(RESULTS.manyMatches(count, shown, places), aroundPlaces(text, uniqueLines, eol, old.split(eol).length));
  }
  // old_text ending in a line break: match its lines, then take the break after them too.
  let lines = old;
  let swap = replacement;
  let breakAfter = false;
  if (old.endsWith(eol) && old.length > eol.length) {
    lines = old.slice(0, -eol.length);
    if (replacement.endsWith(eol)) swap = replacement.slice(0, -eol.length); else breakAfter = true;
  }
  const grow = (/** @type {number} */ start, /** @type {number} */ length) =>
    breakAfter && text.startsWith(eol, start + length) ? length + eol.length : length;
  const many = looseHits(text, lines, eol);
  if (many.length > 1) throw new ToolError(RESULTS.manyMatches(many.length, shown, many.slice(0, 10).map((i) => i + 1)), aroundPlaces(text, many.map((i) => i + 1), eol, lines.split(eol).length));
  const loose = looseMatch(text, lines, eol);
  if (loose) return { start: loose[0], length: grow(loose[0], loose[1]), replaced: swap, note: "" };
  // The same lines, all indented by the same amount more or less (a deep block copied a level off):
  // that shift, and new_text shifted the same way. Anything uneven is refused, with the lines to copy from.
  const moved = shiftedMatch(text, lines, eol);
  const shifted = moved && shiftLines(swap, moved.shift, eol);
  if (!moved || shifted === null) return null;
  return { start: moved.start, length: grow(moved.start, moved.length), replaced: shifted, note: " " + RESULTS.reindented(...describeShift(moved.shift)) };
}

/**
 * An edit worked out against a file's text: where it goes and what goes there, or the ToolError the model is given.
 * One place (old_text once: exactly, then forgiving trailing spaces, then a uniform indentation shift; failing those,
 * old_text copied with read_file's line numbers is tried without them), or with replace_all every place old_text
 * appears, exactly as written (no forgiving there: a loose match in many places is how the wrong text gets changed).
 * The real tool, its preview and the live suite's stand-in all use this, so they can't disagree.
 * @param {string} shown the file, as the model names it @param {string} text @param {any} args old_text, new_text, replace_all
 * @param {string} eol @returns {{old: string, found: {start: number, length: number, replaced: string, note: string, places?: number[]}}}
 */
function planEdit(shown, text, args, eol) {
  const old = toEol(String(args.old_text), eol);
  const replacement = toEol(String(args.new_text), eol);
  if (!old) throw new ToolError(RESULTS.emptyOldText);
  if (old === replacement) throw new ToolError(RESULTS.sameText);
  if (args.replace_all === true || args.replace_all === "true") {
    // Each place in turn, none overlapping the one before (as the replacing below takes them).
    const at = [];
    for (let index = text.indexOf(old); index >= 0; index = text.indexOf(old, index + old.length)) at.push(index);
    if (!at.length) throw notFound(shown, text, withoutLineNumbers(old, eol) ?? old, eol);
    // One stretch of the file, from the first place to the end of the last, with each place replaced in it.
    const end = at[at.length - 1] + old.length;
    const places = [];
    let line = 1;
    let cursor = 0;
    for (const pos of at) {
      for (let nl = text.indexOf("\n", cursor); nl >= 0 && nl < pos; nl = text.indexOf("\n", nl + 1)) line++;
      cursor = pos;
      places.push(line);
    }
    return { old, found: { start: at[0], length: end - at[0], replaced: text.slice(at[0], end).split(old).join(replacement), note: "", places } };
  }
  let found = locate(shown, text, old, replacement, eol);
  const plain = withoutLineNumbers(old, eol);
  if (!found) {
    // Only a line number ("12	", a blank line copied from read_file): nothing is left to look for.
    if (plain === "") throw new ToolError(RESULTS.emptyOldText);
    const plainNew = plain === null ? null : numberedLines(replacement, eol);
    if (plain !== null && plainNew === false) throw new ToolError(RESULTS.numberedNewText);
    const again = plain === null ? null : locate(shown, text, plain, plainNew === true ? /** @type {string} */ (withoutLineNumbers(replacement, eol)) : replacement, eol);
    if (again) found = { ...again, note: " " + RESULTS.numbersLeftOut + again.note };
  }
  if (!found) {
    // Written with spaces against a file indented with tabs, or the other way round: one tab for the same number of
    // spaces on every line, new_text changed the same way, when that gives one place and one reading only.
    const plainNew = plain !== null && numberedLines(replacement, eol) === true ? /** @type {string} */ (withoutLineNumbers(replacement, eol)) : replacement;
    const turned = retabbedMatch(shown, text, plain ?? old, plainNew, eol);
    if (turned) found = { ...turned, note: (plain !== null ? " " + RESULTS.numbersLeftOut : "") + turned.note };
  }
  if (!found) throw notFound(shown, text, plain ?? old, eol);
  return { old, found };
}

/**
 * Search matches (path:line:text) with the lines around each: for every file, its stretches of lines (those around
 * matches near each other joined into one), numbered as read_file numbers them. Up to `max` lines in all; the matches
 * left over are counted and grouped by file. A file that can't be read keeps its bare matching lines.
 * @param {string[]} matches @param {(file: string) => string[] | null} linesOf @param {number} around @param {number} max
 * @returns {{output: string, left: number, unshown: Map<string, number>}}
 */
function formatWithContext(matches, linesOf, around, max) {
  /** @type {Map<string, {lines: number[], bare: string[]}>} */
  const files = new Map();
  for (const match of matches) {
    const parts = /^(.*?):(\d+):/.exec(match);
    if (!parts) continue;
    const entry = files.get(parts[1]) ?? { lines: [], bare: [] };
    entry.lines.push(Number(parts[2]));
    entry.bare.push(match);
    files.set(parts[1], entry);
  }
  /** @type {string[]} */
  const out = [];
  /** @type {Map<string, number>} */
  const unshown = new Map();
  let used = 0;
  let left = 0;
  for (const [file, entry] of files) {
    if (used >= max) {
      left += entry.lines.length;
      unshown.set(file, (unshown.get(file) || 0) + entry.lines.length);
      continue;
    }
    let text = linesOf(file);
    if (!text) { out.push(entry.bare.join("\n")); used += entry.bare.length; continue; }
    if (text.length > 1 && text[text.length - 1] === "") text = text.slice(0, -1); // the line break that ends the file isn't a line
    // Stretches: each match's lines, joined with the next when they touch or overlap.
    /** @type {[number, number, number][]} first line, last line, matches in it */
    const stretches = [];
    for (const line of [...new Set(entry.lines)].sort((a, b) => a - b)) {
      const from = Math.max(1, line - around);
      const to = Math.min(text.length, line + around);
      const last = stretches[stretches.length - 1];
      if (last && from <= last[1] + 1) { last[1] = Math.max(last[1], to); last[2]++; } else stretches.push([from, to, 1]);
    }
    // A long matching line (minified code) is shown around its match, as search found it, not by its start: that
    // could be thousands of characters before the match.
    /** @type {Map<number, string>} */
    const found = new Map(entry.bare.map((match) => {
      const at = /^(.*?):(\d+):/.exec(match);
      return [Number(at?.[2]), at ? match.slice(at[0].length) : ""];
    }));
    for (const [from, to, count] of stretches) {
      if (used >= max) {
        left += count;
        unshown.set(file, (unshown.get(file) || 0) + count);
        continue;
      }
      const shown = text.slice(from - 1, to).map((line, k) => `${from + k}\t${line.length <= 300 ? line
        : /^…|…$/.test(found.get(from + k) ?? "") ? /** @type {string} */ (found.get(from + k)) : line.slice(0, 300) + "…"}`);
      out.push(RESULTS.searchAround(file, from, to) + "\n" + shown.join("\n"));
      used += shown.length + 1;
    }
  }
  return { output: out.join("\n\n") + (left ? "\n\n" + RESULTS.searchAroundCapped(left) : ""), left, unshown };
}

/**
 * Search matches (path:line:text) with the lines around each.
 * @param {string[]} matches @param {(file: string) => string[] | null} linesOf @param {number} around @param {number} max
 */
function withContext(matches, linesOf, around, max) {
  return formatWithContext(matches, linesOf, around, max).output;
}

/** Count search match lines (path:line:text) by file path. @param {string[]} lines @returns {Map<string, number>} */
function countByFile(lines) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const line of lines) {
    const m = /^(.+?):\d+:/.exec(line);
    if (!m) continue;
    counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  return counts;
}

/** Compact summary of files whose matches were omitted by a search cap. @param {Map<string, number>} counts */
function formatUnshownFiles(counts) {
  if (!counts.size) return "";
  const entries = [...counts.entries()];
  const shown = entries.slice(0, 20).map(([file, n]) => `${file} (${n})`);
  return `More matches in: ${shown.join(", ")}` + (entries.length > 20 ? `, … (+${entries.length - 20} files)` : "");
}

/** Text copied from read_file with its line numbers ("12\t…" on every line, counting up; bare "13" allowed for blank lines): without them, else null. */
function withoutLineNumbers(/** @type {string} */ text, /** @type {string} */ eol) {
  const lines = text.split(eol);
  const last = lines.length > 1 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  let expect = -1;
  let sawTab = false;
  for (let k = 0; k < last; k++) {
    const tab = /^(\d+)\t/.exec(lines[k]);
    const bare = !tab ? /^(\d+)$/.exec(lines[k]) : null;
    const match = tab || bare;
    if (!match) return null;
    if (tab) sawTab = true;
    const number = Number(match[1]);
    if (expect !== -1 && number !== expect) return null;
    expect = number + 1;
  }
  if (expect === -1 || !sawTab) return null;
  return lines.map((line, k) => k < last ? line.replace(/^\d+(?:\t|$)/, "") : line).join(eol);
}

/** new_text alongside a numbered old_text: true when it's numbered throughout, null when not at all, false when mixed. */
function numberedLines(/** @type {string} */ text, /** @type {string} */ eol) {
  if (withoutLineNumbers(text, eol) !== null) return true;
  return text.split(eol).some((line) => /^\d+\t/.test(line)) ? false : null;
}

/**
 * Paths most like a missing one, best first: the same parent folders count most (from the file's own folder up).
 * @param {string} wanted the path asked for @param {string[]} found the candidates' paths @returns {string[]}
 */
function rankNearby(wanted, found) {
  const parts = (/** @type {string} */ p) => p.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  const want = parts(wanted).slice(0, -1).reverse();
  const score = (/** @type {string} */ candidate) => {
    const have = parts(candidate).slice(0, -1).reverse();
    let same = 0;
    for (const folder of want) if (have.includes(folder)) same++;
    return same;
  };
  return [...new Set(found)].map((p, order) => ({ p, s: score(p), order }))
    .sort((a, b) => b.s - a.s || a.p.length - b.p.length || a.order - b.order).map((x) => x.p);
}

/**
 * The name a lookup means: "parseRow()" is parseRow, and "Parser.parse" (or Parser::parse, Parser#parse) is the
 * member, parse. @param {string} given
 */
function plainName(given) {
  const name = given.trim().replace(/\s*\(.*\)$/, "");
  const member = /^[\w$]+(?:\.|::|#)([\w$]+)$/.exec(name);
  return member ? member[1] : name;
}

/** Lines from..to (0-based, end excluded) as read_file shows them: number, tab, text (a long one cut). */
function numbered(/** @type {string[]} */ lines, /** @type {number} */ from, /** @type {number} */ to) {
  return lines.slice(from, to).map((line, k) => `${from + k + 1}\t${line.length > 300 ? line.slice(0, 300) + "…" : line}`).join("\n");
}

/** old_text found in several places: the first few unique lines, a line either side of the match span, so the next try can add what's unique. */
function aroundPlaces(/** @type {string} */ text, /** @type {number[]} */ at, /** @type {string} */ eol, span = 1) {
  const lines = text.split(eol);
  const unique = [...new Set(at)];
  const limit = unique.length <= 5 ? unique.length : MISS_PLACES;
  const width = Math.max(1, Math.min(span, 6));
  return unique.slice(0, limit).map((line) => numbered(lines, Math.max(0, line - 2), Math.min(lines.length, line - 1 + width + 1))).join("\n…\n");
}

/**
 * old_text with every line indented by the same amount more or less than the file's, matching in one place only.
 * @returns {{start: number, length: number, shift: {add?: string, remove?: string}} | null}
 */
function shiftedMatch(/** @type {string} */ text, /** @type {string} */ old, /** @type {string} */ eol) {
  const lines = text.split(eol);
  const want = old.split(eol).map((line) => line.trimEnd());
  const first = want.findIndex((line) => line);
  if (first < 0) return null;
  /** @type {{at: number, shift: any} | null} */
  let hit = null;
  for (let i = 0; i + want.length <= lines.length; i++) {
    const have = lines[i + first].trimEnd();
    if (have.trimStart() !== want[first].trimStart()) continue;
    const shift = shiftBetween(indentOf(want[first]), indentOf(have));
    if (!shift) continue;
    if (!want.every((line, k) => { const there = lines[i + k].trimEnd(); return line ? shiftLine(line, shift) === there : there === ""; })) continue;
    if (hit) return null; // more than one place: not a guess to make
    hit = { at: i, shift };
  }
  if (!hit) return null;
  const start = lines.slice(0, hit.at).reduce((sum, line) => sum + line.length + eol.length, 0);
  return { start, length: lines.slice(hit.at, hit.at + want.length).join(eol).length, shift: hit.shift };
}

function indentOf(/** @type {string} */ line) { return /^[ \t]*/.exec(line)?.[0] ?? ""; }

/** From old_text's indentation to the file's: a prefix to add, or one to take off. Tabs for spaces isn't a shift. */
function shiftBetween(/** @type {string} */ from, /** @type {string} */ to) {
  if (from === to) return null;
  if (to.endsWith(from)) return { add: to.slice(0, to.length - from.length) };
  if (from.endsWith(to)) return { remove: from.slice(0, from.length - to.length) };
  return null;
}

/** @param {string} line @param {{add?: string, remove?: string}} shift @returns {string | null} */
function shiftLine(line, shift) {
  if (shift.add !== undefined) return shift.add + line;
  return line.startsWith(/** @type {string} */ (shift.remove)) ? line.slice(/** @type {string} */ (shift.remove).length) : null;
}

/** new_text shifted as old_text was (blank lines left alone); null when a line can't be. @returns {string | null} */
function shiftLines(/** @type {string} */ text, /** @type {{add?: string, remove?: string}} */ shift, /** @type {string} */ eol) {
  const out = [];
  for (const line of text.split(eol)) {
    if (!line.trim()) { out.push(line); continue; }
    const moved = shiftLine(line, shift);
    if (moved === null) return null;
    out.push(moved);
  }
  return out.join(eol);
}

/**
 * old_text indented with spaces where the file has tabs, or with tabs where it has spaces: found by reading one tab as
 * 4 or 2 spaces (tabs to spaces: the file's own unit only), with new_text's indentation changed the same way. Every
 * indented line of both must convert (no mixes, no odd counts). Several readings that place it differently, or one
 * that matches several places, is a guess, and null, as when nothing matches.
 * @returns {{start: number, length: number, replaced: string, note: string} | null}
 */
function retabbedMatch(/** @type {string} */ shown, /** @type {string} */ text, /** @type {string} */ old, /** @type {string} */ replacement, /** @type {string} */ eol) {
  const indents = old.split(eol).filter((line) => line.trim()).map(indentOf).filter(Boolean);
  if (!indents.length) return null;
  const toTabs = indents.every((indent) => /^ +$/.test(indent));
  if (!toTabs && !indents.every((indent) => /^\t+$/.test(indent))) return null;
  let widths = [4, 2];
  if (!toTabs) {
    // The file's own unit: every code line it indents with spaces by a multiple of 4, else of 2 (ignoring JSDoc/block-comment " * " lines).
    const counts = text.split(eol).filter((line) => line.trim() && !/^\s*\*/.test(line)).map(indentOf).filter((indent) => /^ +$/.test(indent)).map((indent) => indent.length);
    widths = !counts.length ? [] : counts.every((n) => n % 4 === 0) ? [4] : counts.every((n) => n % 2 === 0) ? [2] : [];
  }
  /** @type {({width: number, start: number, length: number, replaced: string, note: string} | null)[]} */
  const hits = [];
  for (const width of widths) {
    const was = retabLines(old, eol, width, toTabs);
    if (was === null || was === old) continue;
    const now = retabLines(replacement, eol, width, toTabs);
    let hit;
    try { hit = locate(shown, text, was, now ?? was, eol); } catch { hits.push(null); continue; } // in several places
    if (!hit) continue;
    hits.push(now === null ? null : { width, ...hit }); // new_text that can't be changed the same way: not a guess to make
  }
  if (!hits.length || hits.includes(null)) return null;
  const sure = /** @type {{width: number, start: number, length: number, replaced: string, note: string}[]} */ (hits);
  // Two readings (4 spaces a tab, or 2 and a level less): the one that needs no shift on top, or both the same edit.
  const plain = sure.filter((hit) => !hit.note);
  const pick = sure.length === 1 ? sure[0] : plain.length === 1 ? plain[0]
    : sure.every((hit) => hit.start === sure[0].start && hit.length === sure[0].length && hit.replaced === sure[0].replaced) ? sure[0] : null;
  if (!pick) return null;
  return { start: pick.start, length: pick.length, replaced: pick.replaced, note: " " + RESULTS.retabbed(pick.width, toTabs) + pick.note };
}

/** Each line's leading spaces as tabs (`width` a tab) or its tabs as spaces; blank lines left alone; null when a line can't be. */
function retabLines(/** @type {string} */ text, /** @type {string} */ eol, /** @type {number} */ width, /** @type {boolean} */ toTabs) {
  const out = [];
  for (const line of text.split(eol)) {
    const indent = indentOf(line);
    if (!indent || !line.trim()) { out.push(line); continue; }
    if (toTabs ? !/^ +$/.test(indent) || indent.length % width : !/^\t+$/.test(indent)) return null;
    out.push((toTabs ? "\t".repeat(indent.length / width) : " ".repeat(indent.length * width)) + line.slice(indent.length));
  }
  return out.join(eol);
}

/** @param {{add?: string, remove?: string}} shift @returns {[string, boolean]} the amount, in words, and whether old_text had less */
function describeShift(shift) {
  const chars = shift.add ?? shift.remove ?? "";
  const kind = /^ +$/.test(chars) ? "space" : /^\t+$/.test(chars) ? "tab" : "";
  const amount = kind ? `${chars.length} ${kind}${chars.length === 1 ? "" : "s"}` : "a mix of tabs and spaces";
  return [amount, shift.add !== undefined];
}

function keyOf(/** @type {vscode.Diagnostic} */ d) {
  return `${d.severity}|${d.message}|${d.source ?? ""}`;
}

function problemKeys(/** @type {vscode.Uri} */ uri) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const d of vscode.languages.getDiagnostics(uri)) {
    const k = keyOf(d);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return counts;
}

function short(/** @type {string} */ text, limit = 40) {
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
}

/**
 * Whether `ref` is a safe single git ref (branch, tag, commit SHA, HEAD~3) with no leading dash or range syntax.
 * @param {string} ref
 */
function validGitRef(ref) {
  const s = String(ref ?? "").trim();
  if (!s || s.length > 200 || s.startsWith("-") || s.includes("..")) return false;
  return /^[A-Za-z0-9_][A-Za-z0-9._/@~^-]*$/.test(s);
}

/**
 * Format `git blame --porcelain` into compact `line | sha | YYYY-MM-DD | author | code` lines.
 * @param {string} porcelain
 */
function formatBlame(porcelain) {
  const ZERO = "0000000000000000000000000000000000000000";
  /** @type {Map<string, {author: string, date: string}>} */
  const commits = new Map();
  /** @type {string[]} */
  const out = [];
  let sha = "";
  let lineNo = 0;
  for (const rawLine of String(porcelain ?? "").split(/\r?\n/)) {
    if (rawLine.startsWith("\t")) {
      const meta = commits.get(sha) || { author: "?", date: "" };
      const tag = sha === ZERO ? "uncommitted" : sha.slice(0, 8);
      out.push(`${lineNo} | ${tag} | ${meta.date || "          "} | ${meta.author || "?"} | ${rawLine.slice(1)}`);
      continue;
    }
    const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(rawLine);
    if (header) {
      sha = header[1];
      lineNo = Number(header[2]);
      if (!commits.has(sha)) commits.set(sha, { author: "", date: "" });
      continue;
    }
    const meta = commits.get(sha);
    if (!meta) continue;
    if (rawLine.startsWith("author ")) meta.author = rawLine.slice(7).trim();
    else if (rawLine.startsWith("author-time ")) {
      const secs = Number(rawLine.slice(12).trim());
      if (Number.isFinite(secs) && secs > 0) meta.date = new Date(secs * 1000).toISOString().slice(0, 10);
    }
  }
  return out.join("\n");
}

/**
 * Validate a configured scratch root folder: empty returns "", otherwise must be a local absolute non-root path.
 * @param {string} raw @returns {string} resolved path, or "" if empty/invalid
 */
function validScratchRoot(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const expanded = trimmed.replace(/^~(?=$|[\\/])/, os.homedir());
  if (isNetwork(expanded) || !path.isAbsolute(expanded)) return "";
  const full = path.resolve(expanded);
  if (path.parse(full).root === full) return "";
  return full;
}

module.exports = { savedTextHash: hash, folderRules, giveRules, namedPaths, encodedLike, WorkspaceTools, ToolError, TrashFailed, plainName, treeStamp, collisionStamp, sameEditorPath, sameTargetPath, normalizeRealPath, networkLink, shiftedMatch, shiftLines, looseMatch, notFound, aroundPlaces, locate, withoutLineNumbers, rankNearby, rgGlob, folderEntries, plainNames, ownFile, ownFileAsync, runsPrograms, followedLater, planEdit, withContext, realPath, realPathAsync, within, withoutSignatureLines, stripSignatureBlock, validGitRef, formatBlame, validScratchRoot, diskTextIfNewer, caseless, globPattern, walkFiles, around, aroundLongMatches, outlineEntries, parseStatus, parseNumstat, runGit, locations, positionOf };
