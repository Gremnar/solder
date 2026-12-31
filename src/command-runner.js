// @ts-check
"use strict";
/**
 * General workspace command runner. Runs an approved command via PowerShell on Windows (preferring pwsh.exe
 * when available, else powershell.exe) or /bin/sh elsewhere, preserving the user's real environment.
 * Approvals are UX checkpoints for user control, not an adversarial sandbox.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { stripVTControlCharacters } = require("node:util");

const win = process.platform === "win32";
const DEFAULT_TIMEOUT_S = 120;
const MIN_TIMEOUT_S = 5;
const MAX_TIMEOUT_S = 600;
const MAX_COMMAND_CHARS = 16_000;
const MAX_EXPLANATION_CHARS = 2_000;
const MAX_EXPLANATION_DISPLAY = 280;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_EXCERPT = 24_000;
const HEAD = 8_000;
const GAP = "\n[... output omitted ...]\n";
const START = 2_000, BEFORE = 600, END = 10_000;
const WINDOW = 64 * 1024;
/** After the command's own exit, how long output held open by a background child must stay quiet. */
const GRACE = 1000;
/** After a stop/timeout, how long to wait for output pipes to close. */
const SETTLE = 5000;
const hash = (/** @type {string|Buffer} */ data) => crypto.createHash("sha256").update(data).digest("hex");

const ABSOLUTE = win ? /^[a-z]:[\\/]/i : /^\//;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/;
const DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const REFUSED_TRUSTED = /^(?:cmd|sudo|su|doas|pkexec|runas|gsudo)$/;

const INDENT = String.raw`(?:[ \t]|\x1b\[[0-9;]{0,16}m){0,80}`;
/** @param {string[]} starts @param {string[]} within */
const lines = (starts, within) => new RegExp("^(?:" + INDENT + "(?:" + starts.join("|") + ")|(?!" + INDENT
  + String.raw`(?:ok\b|PASS(?:ED)?\b|[\u2714\u2713\u221a]|# Subtest:)).{0,400}?(?:` + within.join("|") + "))", "m");
/** Failure-line detectors for preserving the first relevant failure in truncated command output. */
const SIGNS = [
  lines([String.raw`not ok\b(?!.{0,400}# ?(?:TODO|SKIP|todo|skip)\b)`, String.raw`Traceback \(most recent call last\)`,
    String.raw`error(?:\[\w{1,16}\]| [A-Z]{1,8}\d{1,6}):`, String.raw`\d{1,6}:\d{1,6} {1,12}error\b`, "npm (?:ERR!|error) ", "panic:",
    String.raw`[\u2716\u2717\u2718\u00d7\u274c] `],
  [String.raw`\b(?:FAIL(?:ED|URES?)?|AssertionError)\b`, String.raw`(?:[:)]| -) (?:fatal )?error(?::| [A-Z]{1,8}\d{1,6}:)`,
    String.raw`\bpanicked at\b`]),
  lines(["(?:fatal )?error:", "fatal:", "Failed "], [String.raw`\bERRORS?\b`, String.raw`(?:Error|Exception)(?::| \[)`]),
];

/** @param {string} name */
function isNetworkPath(name) {
  return typeof name === "string" && /^(?:[\\/]{2}|\\\?\?\\UNC\\|\\\\[?.]\\UNC\\)/i.test(name.trim());
}

/**
 * Normalize a Windows native realpath result (`\\?\UNC\...` -> `\\...`, `\\?\X:\...` -> `X:\...`),
 * returning "" for kernel/device/volume paths (e.g. `\Device\Mup\...`, `\\?\Volume{...}\...`) that
 * cannot be compared as DOS or UNC paths.
 * @param {string} name
 */
function normalizeRealPath(name) {
  if (!win || typeof name !== "string") return name;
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
 * Try `fs.realpathSync.native` and normalize Windows extended prefixes.
 * Falls back cleanly to `path.resolve(full)` with `resolved: false` when Windows SMB/DFS/offline-files
 * drivers throw or return an unmappable kernel/volume path.
 * @param {string} full
 * @returns {{path: string, resolved: boolean}}
 */
function tryRealPath(full) {
  const fallback = path.resolve(full);
  try {
    const normalized = normalizeRealPath(fs.realpathSync.native(fallback));
    if (normalized) return { path: normalized, resolved: true };
  } catch { /* SMB/DFS/offline-files driver error: fall back to lexical path */ }
  return { path: fallback, resolved: false };
}

/** @param {string} a @param {string} b */
function samePath(a, b) {
  return path.relative(a, b) === "";
}

/**
 * Resolve a symlink/junction target string without touching the target filesystem.
 * @param {string} from @param {string} text @returns {string | null}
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
 * Walk path components strictly below `stopRoot` via lstat/readlink only to detect any link leading
 * to an external UNC/network path before statSync/realpathSync can block on an unreachable server.
 * Segments at or above `stopRoot` belong to the user's trusted workspace/working folder and are never rejected.
 * @param {string} full @param {string} stopRoot @param {string[]} [allowedShares] @param {boolean} [allowMappedReparse]
 */
function hasNetworkLink(full, stopRoot, allowedShares = [], allowMappedReparse = false) {
  const allowed = (/** @type {string} */ target) => allowedShares.some(share => under(target, share));
  const rootResolved = path.resolve(stopRoot);
  for (let at = path.resolve(full), hops = 0; ;) {
    if (isNetworkPath(at) && !allowed(at)) return true;
    const start = under(at, rootResolved) ? rootResolved : path.parse(at).root;
    const parts = path.relative(start, at).split(/[\\/]/).filter(Boolean);
    let dir = start, next = "";
    for (let i = 0; i < parts.length && !next; i++) {
      dir = path.join(dir, parts[i]);
      let st;
      try { st = fs.lstatSync(dir, { throwIfNoEntry: false }); } catch { continue; }
      if (!st || !st.isSymbolicLink()) continue;
      let target;
      try { target = linkTarget(path.dirname(dir), fs.readlinkSync(dir)); } catch (err) {
        const code = /** @type {any} */ (err)?.code;
        if (win && allowMappedReparse && (code === "EINVAL" || code === "ENOTSUP") && under(dir, rootResolved)) {
          return false;
        }
        return true;
      }
      if (target === "") return false;
      if (target === null || (isNetworkPath(target) && !allowed(target)) || ++hops > 40) return true;
      next = path.join(target, ...parts.slice(i + 1));
    }
    if (!next) return false;
    at = next;
  }
}

/**
 * Resolve and validate a command working directory inside the user's trusted workspace / chat working folder
 * (`root`: local drive, mapped network drive, DFS share, or direct UNC share).
 * Trusts `root` itself (never rejecting it for mapped-drive/DFS reparse points or `realpathSync.native` driver
 * quirks), while rejecting model-supplied external UNC strings and external network-pointing links strictly below
 * `root` before calling `statSync`/`realpathSync`. When `workspaceRoot` is an ancestor of `root` (chat working
 * subfolder), tolerates a repeated workspace-relative `cwd` prefix that resolves to `root` or inside it.
 * Preserves mapped-drive paths in `launchCwd` so Windows `.cmd`/`.bat` shims do not fail with UNC working dirs.
 * @param {string} root @param {string} [rawCwd]
 * @param {{workspaceRoot?: string, onProblem?: (detail: string) => void}} [options]
 * @returns {{cwd: string, launchCwd: string, realRoot: string, realCwd: string} | null}
 */
function resolveWorkspaceCwd(root, rawCwd = "", options = {}) {
  const fail = (/** @type {string} */ detail) => {
    try { if (typeof options?.onProblem === "function") options.onProblem(detail); } catch { /* ignore */ }
    return null;
  };
  if (typeof root !== "string" || !root.trim()) return fail("no working folder is set");
  const trimmedRoot = root.trim();
  if (!path.isAbsolute(trimmedRoot)) return fail(`working folder is not an absolute path: ${trimmedRoot}`);
  const resolvedRoot = path.resolve(trimmedRoot);
  const rootIsNetwork = isNetworkPath(resolvedRoot);

  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (trimmed && isNetworkPath(trimmed)) {
    const directCandidate = path.resolve(resolvedRoot, trimmed);
    if (!rootIsNetwork || !isNetworkPath(directCandidate) || !under(directCandidate, resolvedRoot)) {
      return fail(`external network path is not allowed: ${trimmed}`);
    }
  }

  let rootIsDir = false;
  try { rootIsDir = fs.statSync(resolvedRoot).isDirectory(); } catch { rootIsDir = false; }
  if (!rootIsDir) return fail(`working folder does not exist or is not a directory: ${resolvedRoot}`);

  const rootReal = tryRealPath(resolvedRoot);
  const allowedShares = [
    ...(rootIsNetwork ? [resolvedRoot] : []),
    ...(isNetworkPath(rootReal.path) ? [rootReal.path] : []),
  ];
  const allowMappedReparse = rootIsNetwork || isNetworkPath(rootReal.path) || !rootReal.resolved;

  /** @param {string} realRoot @param {string} realCwd @param {string} candidate */
  const finish = (realRoot, realCwd, candidate) => {
    const rel = path.relative(realRoot, realCwd);
    const mappedCwd = !rootIsNetwork && isNetworkPath(realCwd)
      ? (rel ? path.join(resolvedRoot, rel) : resolvedRoot)
      : "";
    const cwd = under(candidate, resolvedRoot) ? candidate : (mappedCwd || realCwd);
    const launchCwd = mappedCwd || realCwd;
    return { cwd, launchCwd, realRoot, realCwd };
  };

  if (!trimmed) return finish(rootReal.path, rootReal.path, resolvedRoot);

  let candidate = path.resolve(resolvedRoot, trimmed);
  if (samePath(candidate, resolvedRoot)) return finish(rootReal.path, rootReal.path, resolvedRoot);

  if (isNetworkPath(candidate) && (!rootIsNetwork || !under(candidate, resolvedRoot))) {
    return fail(`external network path is not allowed: ${trimmed}`);
  }
  if (!under(candidate, resolvedRoot)) {
    return fail(`resolves outside the working folder ${resolvedRoot}: ${candidate}`);
  }

  if (hasNetworkLink(candidate, resolvedRoot, allowedShares, allowMappedReparse)) {
    return fail(`contains a link to an external network path: ${candidate}`);
  }

  let existsAsDir = false;
  try { existsAsDir = fs.statSync(candidate).isDirectory(); } catch { existsAsDir = false; }

  // If the chat's working folder is a subfolder of the workspace and the model repeated that
  // workspace-relative prefix (e.g. cwd: "sub/project"), accept it when it lands on or inside `resolvedRoot`.
  if (!existsAsDir && !path.isAbsolute(trimmed) && !isNetworkPath(trimmed) && typeof options?.workspaceRoot === "string" && options.workspaceRoot.trim()) {
    const wsRoot = path.resolve(options.workspaceRoot.trim());
    if (under(resolvedRoot, wsRoot) && !samePath(resolvedRoot, wsRoot)) {
      const alt = path.resolve(wsRoot, trimmed);
      if (under(alt, resolvedRoot)) {
        if (samePath(alt, resolvedRoot)) return finish(rootReal.path, rootReal.path, resolvedRoot);
        const normalizedAlt = path.join(resolvedRoot, path.relative(resolvedRoot, alt));
        if (hasNetworkLink(normalizedAlt, resolvedRoot, allowedShares, allowMappedReparse)) {
          return fail(`contains a link to an external network path: ${normalizedAlt}`);
        }
        try {
          if (fs.statSync(normalizedAlt).isDirectory()) {
            candidate = normalizedAlt;
            existsAsDir = true;
          }
        } catch { /* keep primary failure below */ }
      }
    }
  }

  if (!existsAsDir) return fail(`directory does not exist or is not a directory: ${candidate}`);

  const cwdReal = tryRealPath(candidate);
  if (rootReal.resolved && cwdReal.resolved) {
    if (!under(cwdReal.path, rootReal.path)) {
      return fail(`resolves outside the working folder ${resolvedRoot}: ${trimmed}`);
    }
    return finish(rootReal.path, cwdReal.path, candidate);
  }
  return finish(resolvedRoot, candidate, candidate);
}

/** @param {string} name */
function localPath(name) {
  return typeof name === "string" && path.isAbsolute(name) && path.resolve(name) === name
    && !/^[\\/]{2}|[\x00-\x1f\x7f"*?\u202a-\u202e\u2066-\u2069]/.test(name)
    && (!win || /^[a-z]:\\[^:]+$/i.test(name));
}

/** @param {string} file @param {string} parent */
function under(file, parent) {
  const relative = path.relative(parent, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

/** @param {NodeJS.ProcessEnv} env @param {string} name */
const readEnv = (env, name) => env[win ? Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase()) ?? name : name];

/** Normalize line endings and trim outer whitespace for stable display and remember keys. @param {string} text */
function normalizeCommand(text) {
  return String(text || "").replace(/\r\n/g, "\n").trim();
}

/**
 * Normalize a model-supplied command explanation into bounded single-paragraph plain text,
 * stripping control and BiDi override characters (returning "" when absent or blank).
 * @param {any} text
 */
function normalizeExplanation(text) {
  if (typeof text !== "string") return "";
  const cleaned = text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= MAX_EXPLANATION_DISPLAY) return cleaned;
  return cleaned.slice(0, MAX_EXPLANATION_DISPLAY - 1).replace(/[\ud800-\udbff]$/, "").trimEnd() + "…";
}

/** Clamp requested timeout seconds to [MIN_TIMEOUT_S, MAX_TIMEOUT_S]. @param {any} value */
function clampTimeout(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_TIMEOUT_S;
  return Math.round(Math.min(MAX_TIMEOUT_S, Math.max(MIN_TIMEOUT_S, value)));
}

/**
 * Validate `run` tool arguments: `{ command: string, explanation?: string, cwd?: string, timeout_seconds?: number }`.
 * Returns "" when valid, or a short reason naming the offending field.
 * `explanation` stays optional here so legacy calls and models that omit it still work without an extra retry.
 * @param {any} args @returns {string}
 */
function commandProblem(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments must be a JSON object";
  const unknown = Object.keys(args).filter(k => k !== "command" && k !== "explanation" && k !== "cwd" && k !== "timeout_seconds");
  if (unknown.length) return `unexpected field: ${unknown.join(", ")}`;
  const { command, explanation, cwd, timeout_seconds: timeout } = args;
  if (typeof command !== "string" || !command.trim() || command.length > MAX_COMMAND_CHARS
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) return "invalid command";
  if (explanation !== undefined && (typeof explanation !== "string" || explanation.length > MAX_EXPLANATION_CHARS
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(explanation))) return "invalid explanation";
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 512 || /[\x00-\x1f\x7f]/.test(cwd))) return "invalid cwd";
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) return "invalid timeout_seconds";
  return "";
}

/** @param {any} args @returns {boolean} */
function validCommand(args) {
  return !commandProblem(args);
}

/**
 * Locate an executable by bare name on PATH outside project folders (used by `src/tools.js` for `git`).
 * @param {string} name @param {string[]} folders @param {NodeJS.ProcessEnv} [env]
 */
function trustedProgram(name, folders, env = process.env) {
  const short = win ? path.basename(name).toLowerCase().replace(/\.(?:exe|com)$/, "") : path.basename(name);
  if (!NAME.test(name) || DEVICE.test(name) || REFUSED_TRUSTED.test(short)) return "";
  const roots = [];
  for (const folder of folders) {
    roots.push(folder);
    try { roots.push(fs.realpathSync.native(folder)); } catch { /* Not there. */ }
  }
  const seen = new Set();
  const names = !win || /\.(?:exe|com)$/i.test(name) ? [name] : [name + ".exe", name + ".com"];
  for (const raw of String(readEnv(env, "PATH") ?? "").split(path.delimiter).slice(0, 256)) {
    const dir = ABSOLUTE.test(raw) ? path.resolve(raw) : "";
    const id = win ? dir.toLowerCase() : dir;
    if (!localPath(dir) || seen.has(id)) continue;
    seen.add(id);
    try {
      const realDir = fs.realpathSync.native(dir);
      if (!fs.statSync(realDir).isDirectory() || roots.some(f => under(dir, f) || under(realDir, f))) continue;
      for (const candidate of names.map(n => path.join(dir, n))) {
        try {
          const real = fs.realpathSync.native(candidate);
          const stat = fs.statSync(real);
          const realShort = win ? path.basename(real).toLowerCase().replace(/\.(?:exe|com)$/, "") : path.basename(real);
          if (!stat.isFile() || REFUSED_TRUSTED.test(realShort) || roots.some(f => under(real, f))) continue;
          if (!win) fs.accessSync(real, fs.constants.X_OK);
          return candidate;
        } catch { /* Not in this folder. */ }
      }
    } catch { /* Missing PATH entry. */ }
  }
  return "";
}

/** @type {{key: string, value: string} | null} */
let cachedShell = null;

/**
 * Find the shell executable for `run`. On Windows, prefer `pwsh.exe` on PATH, falling back to `powershell.exe`.
 * Caches by `(PATH, SystemRoot)` so `run` doesn't stat every PATH entry on every command.
 * @param {NodeJS.ProcessEnv} env
 */
function findShell(env = process.env) {
  if (!win) return "/bin/sh";
  const rawPath = String(readEnv(env, "PATH") ?? "");
  const sysRoot = readEnv(env, "SystemRoot") || "C:\\Windows";
  const key = `${rawPath}\0${sysRoot}`;
  if (cachedShell && cachedShell.key === key && cachedShell.value !== "powershell.exe") {
    return cachedShell.value;
  }
  const pathDirs = rawPath.split(path.delimiter).map(d => d.trim()).filter(Boolean);
  for (const exe of ["pwsh.exe", "powershell.exe"]) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, exe);
      try {
        if (fs.statSync(candidate).isFile()) {
          cachedShell = { key, value: candidate };
          return candidate;
        }
      } catch { /* Missing. */ }
    }
    if (exe === "powershell.exe") {
      const fallback = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      try {
        if (fs.statSync(fallback).isFile()) {
          cachedShell = { key, value: fallback };
          return fallback;
        }
      } catch { /* Missing. */ }
    }
  }
  return "powershell.exe";
}

/**
 * Wrap a PowerShell command for UTF-8 output and faithful exit codes for native executables, cmdlets,
 * parse errors, and explicit `exit N`, without discarding buffered formatted output.
 * @param {string} command
 */
function powerShellScript(command) {
  return "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}\n"
    + "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n"
    + "$ProgressPreference = 'SilentlyContinue'\n"
    + "$global:LASTEXITCODE = 0\n"
    + command + "\n"
    + "$__solder_ok = $?; $__solder_code = $LASTEXITCODE\n"
    + "if (-not $__solder_ok) { if ($__solder_code -and $__solder_code -ne 0) { $host.SetShouldExit($__solder_code) } else { $host.SetShouldExit(1) } }\n"
    + "elseif ($__solder_code -and $__solder_code -ne 0) { $host.SetShouldExit($__solder_code) }\n";
}

/**
 * Plan a workspace command for approval and execution.
 * Resolves `cwd` inside the workspace root and creates a stable per-chat remember key from `(command, resolved cwd)`.
 * Every valid command is repeatable (`repeatable: true`) and preserves the user's real environment.
 *
 * @param {{cwd:string, workspaceRoot?:string, binding?:string, env?:NodeJS.ProcessEnv}} context
 * @param {any} args
 * @param {(code:"invalid"|"folder"|"other", detail?:string)=>void} [reportProblem]
 * @returns {{program:string, argv:string[], cwd:string, launchCwd:string, realRoot:string, realCwd:string, command:string, explanation:string, key:string, stamp:string, repeatable:true,
 *   timeoutMs:number, timeoutSeconds:number, env:NodeJS.ProcessEnv} | null}
 */
function commandPlan({ cwd: root, workspaceRoot = "", binding = "", env = process.env }, args, reportProblem) {
  const refuse = (/** @type {"invalid"|"folder"|"other"} */ code, detail = "") => {
    try { if (typeof reportProblem === "function") reportProblem(code, detail); } catch { /* Refusal stands. */ }
    return null;
  };
  if (!validCommand(args)) return refuse("invalid");
  let folderDetail = "";
  const resolved = resolveWorkspaceCwd(root, typeof args.cwd === "string" ? args.cwd : "", {
    workspaceRoot,
    onProblem: detail => { folderDetail = detail; },
  });
  if (!resolved) return refuse("folder", folderDetail);
  const { cwd: runDir, realRoot, realCwd } = resolved;
  const command = normalizeCommand(args.command);
  const explanation = normalizeExplanation(args.explanation);
  const timeoutSeconds = clampTimeout(args.timeout_seconds);
  const program = findShell(env);
  const argv = win
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powerShellScript(command)]
    : ["-c", command];
  const canonicalCwd = win ? realCwd.toLowerCase() : realCwd;
  const key = hash(JSON.stringify(["run", binding, command, canonicalCwd]));
  return {
    program,
    argv,
    cwd: runDir,
    launchCwd: resolved.launchCwd,
    realRoot,
    realCwd,
    command,
    explanation,
    key,
    stamp: key,
    repeatable: true,
    timeoutMs: timeoutSeconds * 1000,
    timeoutSeconds,
    env: { ...env },
  };
}

/** @param {string} text */
function clean(text) {
  return stripVTControlCharacters(text).replace(/\r\n/g, "\n").split("\n").map(line => {
    let end = line.length;
    while (end && line.charCodeAt(end - 1) === 13) end--;
    return line.slice(line.lastIndexOf("\r", end - 1) + 1, end);
  }).join("\n").replace(/[\x00-\x08\x0b\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

/**
 * Cleaned text in at most `most` characters: all of it, or its start and end around an omission marker.
 * @param {string} text @param {number} head @param {number} most @param {"trim"|"trimStart"|"trimEnd"} [trim]
 */
function ends(text, head, most, trim = "trim") {
  const whole = text.length <= 2 * WINDOW;
  const first = clean(whole ? text : text.slice(0, WINDOW))[trim]();
  if (whole && first.length <= most) return { excerpt: first, clipped: false };
  const last = whole ? first : clean(text.slice(-WINDOW))[trim]();
  return { clipped: true, excerpt: first.slice(0, head).replace(/[\ud800-\udbff]$/, "") + GAP
    + last.slice(-(most - head - GAP.length)).replace(/^[\udc00-\udfff]/, "") };
}

/**
 * Truncate command output to MAX_EXCERPT characters, preserving start, first failure line (when failing), and tail.
 * @param {string} text @param {boolean} failed
 */
function excerptOf(text, failed) {
  const plain = ends(text, HEAD, MAX_EXCERPT);
  if (!failed || !plain.clipped) return plain;
  const [specific, general] = SIGNS;
  let at = text.search(specific);
  if (at < 0) {
    at = text.search(general);
    if (at < HEAD - BEFORE) return plain;
  }
  if (text.length - at <= MAX_EXCERPT - HEAD - GAP.length) return plain;
  const before = ends(text.slice(0, at), START, START + GAP.length + BEFORE, "trimStart");
  const room = MAX_EXCERPT - 1 - before.excerpt.length;
  const after = ends(text.slice(at), room - GAP.length - END, room, "trimEnd");
  return { clipped: before.clipped || after.clipped, excerpt: before.excerpt.replace(/[^\n]$/, "$&\n") + after.excerpt };
}

/**
 * Terminate a command and its full process tree.
 * Calls `onDone` once termination finishes (or immediately when no external killer process is needed).
 * @param {ReturnType<typeof spawn>} child @param {boolean} gone @param {() => void} [onDone]
 */
function killTree(child, gone, onDone) {
  const pid = child.pid;
  const single = () => { try { child.kill("SIGKILL"); } catch { /* Already gone. */ } };
  if (!pid) { onDone?.(); return; }
  if (!win) {
    try { process.kill(-pid, "SIGKILL"); } catch { single(); }
    onDone?.();
    return;
  }
  if (gone) { onDone?.(); return; }
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    single();
    onDone?.();
  };
  try {
    const system = process.env.SystemRoot || "";
    const sysRoot = localPath(system) ? system : "C:\\Windows";
    const killer = spawn(path.join(sysRoot, "System32", "taskkill.exe"),
      ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, shell: false, env: { SystemRoot: sysRoot } });
    killer.once("error", done).once("exit", done);
  } catch { done(); }
}

/**
 * Execute a planned command non-interactively with bounded memory capture (2 MiB) and timeout/abort process-tree kill.
 * @param {NonNullable<ReturnType<typeof commandPlan>>} plan @param {AbortSignal} signal
 * @param {number} [timeoutMs]
 * @returns {Promise<{code:number|null, issue:string, excerpt:string, clipped:boolean, lossy?:true}>}
 */
function executeCommand(plan, signal, timeoutMs = plan.timeoutMs || DEFAULT_TIMEOUT_S * 1000) {
  let lossy = false;
  let detached = false;
  const report = (/** @type {number|null} */ code, /** @type {string} */ issue, text = "") =>
    ({ code: issue ? null : code, issue, ...excerptOf(text, !issue && !!code), ...(lossy ? { lossy: true } : {}), ...(detached ? { detached: true } : {}) });
  if (signal.aborted) return Promise.resolve(report(null, "stopped"));
  return new Promise(resolve => {
    /** @type {ReturnType<typeof spawn>} */
    let child;
    try {
      child = spawn(plan.program, plan.argv, {
        cwd: plan.cwd, env: plan.env || process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false, detached: !win,
      });
    } catch {
      resolve(report(null, "start"));
      return;
    }
    let reason = "", done = false, gone = false, closed = false, killing = false, size = 0;
    /** @type {number|null} */
    let status = null;
    /** @type {NodeJS.Timeout|undefined} */
    let settle;
    /** @type {string[]} */
    const text = [];
    const streams = [child.stdout, child.stderr].map(stream => ({ stream, text: new StringDecoder("utf8"),
      strict: new TextDecoder("utf-8", { fatal: true }), open: true }));
    const strictly = (/** @type {typeof streams[number]} */ s, /** @type {Buffer | undefined} */ buffer = undefined) => {
      if (lossy) return;
      try { buffer ? s.strict.decode(buffer, { stream: true }) : s.strict.decode(); } catch { lossy = true; }
    };
    const flush = (/** @type {typeof streams[number]} */ s) => {
      if (!s.open) return;
      s.open = false;
      if (reason) return;
      text.push(s.text.end());
      strictly(s);
    };
    const finish = () => {
      if (done) return;
      for (const s of streams) flush(s);
      done = true;
      clearTimeout(timer);
      clearTimeout(settle);
      signal.removeEventListener("abort", abort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(report(status, reason || (status === null ? "interrupted" : ""), text.join("")));
    };
    const stop = (/** @type {string} */ why) => {
      if (reason || done) return;
      reason = why;
      const openPipes = streams.some(s => s.open);
      if (gone && openPipes && (why === "stopped" || why === "timeout")) detached = true;
      killing = true;
      killTree(child, gone, () => {
        killing = false;
        if (closed) finish();
      });
      clearTimeout(settle);
      settle = setTimeout(() => {
        if ((why === "stopped" || why === "timeout") && streams.some(s => s.open)) detached = true;
        finish();
      }, gone ? 0 : SETTLE);
    };
    const abort = () => stop("stopped");
    const limitMs = timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_S * 1000 ? timeoutMs : DEFAULT_TIMEOUT_S * 1000;
    const timer = setTimeout(() => stop("timeout"), limitMs);
    signal.addEventListener("abort", abort, { once: true });
    for (const s of streams) {
      s.stream?.on("data", (/** @type {Buffer} */ buffer) => {
        if (done || reason) return;
        size += buffer.length;
        if (size > MAX_BYTES) stop("limit");
        else {
          text.push(s.text.write(buffer));
          strictly(s, buffer);
        }
      });
      s.stream?.on("end", () => { if (!done) flush(s); });
      s.stream?.on("error", () => stop("capture"));
    }
    child.once("error", () => {
      if (child.pid) return;
      reason ||= "start";
      finish();
    });
    child.once("exit", code => {
      gone = true;
      status = code;
      const quiet = (/** @type {number} */ rounds) => {
        const read = size;
        settle = setTimeout(() => setImmediate(() => {
          if (done || reason) return;
          if (size === read || rounds <= 1) finish();
          else quiet(rounds - 1);
        }), GRACE);
      };
      if (!reason) quiet(5);
    });
    child.once("close", code => {
      status = code;
      closed = true;
      if (!killing) finish();
    });
  });
}

module.exports = {
  validCommand,
  commandProblem,
  commandPlan,
  executeCommand,
  resolveWorkspaceCwd,
  trustedProgram,
  normalizeCommand,
  normalizeExplanation,
  clampTimeout,
  findShell,
  DEFAULT_TIMEOUT_S,
  MIN_TIMEOUT_S,
  MAX_TIMEOUT_S,
  MAX_EXPLANATION_CHARS,
  MAX_EXPLANATION_DISPLAY,
  MAX_EXCERPT,
};
