// @ts-check
"use strict";
/**
 * One fixed Node test invocation. Only the selected test paths come from the model.
 * The permission flags limit accidents in trusted code. They are not a sandbox.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { stripVTControlCharacters } = require("node:util");

const OPTIONS = ["--permission", "--allow-fs-read=.", "--test", "--test-isolation=none", "--test-reporter=tap", "--test-timeout=30000", "--"];
const MAX_BYTES = 512 * 1024;
const DEADLINE = 60_000;
const MAX_EXCERPT = 4800;
const hash = (/** @type {string|Buffer} */ data) => crypto.createHash("sha256").update(data).digest("hex");

/** Exact JSON only. Normalizes equivalent relative Windows separators (`\`) and leading `./` prefixes,
 * while rejecting absolute/UNC paths, traversals, control characters, unknown fields, and duplicates.
 * @param {any} args @returns {string[] | null} */
function testFiles(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).some(k => k !== "files" && k !== "scratch")
    || (Object.hasOwn(args, "scratch") && args.scratch !== undefined && typeof args.scratch !== "boolean")
    || !Array.isArray(args.files) || !args.files.length || args.files.length > 8) return null;
  const files = [];
  for (const raw of args.files) {
    if (typeof raw !== "string" || raw.length > 240 || !raw.length) return null;
    let file = raw.replace(/\\/g, "/");
    while (file.startsWith("./")) file = file.slice(2);
    if (!file.length) return null;
    const parts = file.split("/");
    if (parts.some(s => !/^[\p{L}\p{N}_][\p{L}\p{N}._ -]*$/u.test(s) || /[ .]$/.test(s)
      || /^(?:node_modules|con|prn|aux|nul|(?:com|lpt)[0-9])(?:\.|$)/i.test(s))) return null;
    if (!/(?:^|[._-])(?:test|spec)\.[cm]?js$/.test(parts.at(-1) || "")) return null;
    files.push(file);
  }
  return new Set(files.map(x => x.toLowerCase())).size === files.length ? files : null;
}

/** Return "" when valid, or a short reason naming the offending field. @param {any} args */
function testArgsProblem(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments must be a JSON object";
  const unknown = Object.keys(args).filter(k => k !== "files" && k !== "scratch");
  if (unknown.length) return `unexpected field: ${unknown.join(", ")}`;
  if (Object.hasOwn(args, "scratch") && args.scratch !== undefined && typeof args.scratch !== "boolean") return "invalid scratch";
  if (!testFiles(args)) return "invalid files";
  return "";
}

/** @param {string} name */
function localPath(name) {
  return typeof name === "string" && path.isAbsolute(name) && path.resolve(name) === name
    && !/^[\\/]{2}|[\x00-\x1f\x7f"*?\u202a-\u202e\u2066-\u2069]/.test(name)
    && (process.platform !== "win32" || /^[a-z]:\\[^:]+$/i.test(name));
}

/** @param {string} file @param {string} parent */
function under(file, parent) {
  const relative = path.relative(parent, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

/** The program comes only from machine settings or policy. Never search PATH or a project for it.
 * @param {string} program @param {string[]} folders */
function trustedRuntime(program, folders) {
  if (!localPath(program) || path.basename(program) !== (process.platform === "win32" ? "node.exe" : "node")) return false;
  try {
    const real = fs.realpathSync.native(program);
    return localPath(real) && fs.statSync(real).isFile() && path.basename(real) === path.basename(program)
      && !folders.some(root => !localPath(root) || under(program, root) || under(real, root)
        || (fs.existsSync(root) && under(real, fs.realpathSync.native(root))));
  } catch { return false; }
}

/** @param {string} full */
function identity(full) {
  const s = fs.statSync(full, { bigint: true });
  return [s.dev, s.ino, s.birthtimeNs].map(String);
}

/**
 * The working folder by its real path, when the name it was given differs only in how its folders are spelled (an 8.3
 * short name such as RUNNER~1): on Windows, the same drive, as many folders, none of them a link or junction, and each
 * the same folder as the real path's at the same depth. Node's read permission is matched against real paths, so the
 * tests run there. Anything else, such as a link, a junction or a substituted drive on the way, gives "".
 * @param {string} cwd @param {string} real
 */
function sameFolder(cwd, real) {
  if (!path.relative(real, cwd)) return real;
  if (process.platform !== "win32") return "";
  const given = cwd.split(path.sep), found = real.split(path.sep);
  if (given.length !== found.length || given[0].toLowerCase() !== found[0].toLowerCase()) return "";
  for (let at = 2; at <= given.length; at++) {
    const named = given.slice(0, at).join(path.sep), actual = found.slice(0, at).join(path.sep);
    if (fs.lstatSync(named).isSymbolicLink() || fs.lstatSync(actual).isSymbolicLink()
      || identity(named).join() !== identity(actual).join()) return "";
  }
  return real;
}

/**
 * Capture the exact targets for the approval card. Repeat under the project lock before spawn. `problem("folder")`
 * is told when the working folder is refused only because it isn't the same folder as its real path.
 * @param {{program:string, cwd:string, folders:string[], binding:string, dirty:(file:string)=>boolean, problem?:(what:"folder")=>void}} context
 * @param {any} args
 */
function testPlan({ program, cwd, folders, binding, dirty, problem }, args) {
  const files = testFiles(args);
  if (!files || !binding || !localPath(cwd) || cwd === path.parse(cwd).root || !trustedRuntime(program, folders)) return null;
  try {
    const folder = fs.realpathSync.native(cwd);
    const base = localPath(folder) && fs.statSync(folder).isDirectory() ? sameFolder(cwd, folder) : "";
    if (!base) {
      if (localPath(folder) && path.relative(folder, cwd)) problem?.("folder");
      return null;
    }
    const real = fs.realpathSync.native(program);
    if (under(real, base) || under(program, base)) return null;
    const binary = fs.statSync(real, { bigint: true });
    const runtime = [real, ...identity(real), String(binary.size), String(binary.mtimeNs), String(binary.ctimeNs)];
    const targets = [];
    for (const name of files) {
      let full = base;
      for (const part of name.split("/")) {
        full = path.join(full, part);
        if (fs.lstatSync(full).isSymbolicLink()) return null;
      }
      const st = fs.statSync(full);
      // An editor may hold the file by either name.
      if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024 || dirty(full) || dirty(path.join(cwd, ...name.split("/")))
        || path.relative(full, fs.realpathSync.native(full))) return null;
      targets.push(hash(fs.readFileSync(full)));
    }
    const argv = [...OPTIONS, ...files.map(n => "./" + n)];
    // The copyable display is for manual use in the shown folder. Only argv is used to start Node.
    const display = process.platform === "win32"
      ? "& '" + program.replace(/['\u2018-\u201b]/g, c => c + c) + "'"
      : "'" + program.replaceAll("'", "'\\''") + "'";
    const command = display + " "
      + argv.map(a => a.includes(" ") ? "'" + a + "'" : a).join(" ");
    const key = hash(JSON.stringify([binding, program, runtime, base, identity(base), !!args.scratch, argv]));
    // `cwd` is where the tests run; `folder` is the name the working folder was given, for locking it by both.
    return { program, cwd: base, folder: cwd, argv, command, key, stamp: hash(JSON.stringify([key, targets])), files };
  } catch { return null; }
}

/** Truncate before it reaches the transcript. Center long failures on the first failing test.
 * @param {string} text @param {number|null} code @param {string} issue @param {string[]} [files] */
function testReport(text, code, issue, files = []) {
  const raw = stripVTControlCharacters(text).replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  // File-level logging can precede the reporter. Require exactly one complete report.
  const headers = [...raw.matchAll(/^TAP version 13$/gm)];
  const report = headers.length === 1 ? raw.slice(headers[0].index) : "";
  const failureLine = /^[ \t]*not ok\b(?![^\n]* # (?:TODO|SKIP)\b)/mi;
  const unexpected = (report || raw).search(failureLine);
  const first = unexpected < 0 ? -1 : unexpected + (report ? headers[0].index || 0 : 0);
  const start = first > MAX_EXCERPT / 2 ? Math.max(0, first - 160) : 0;
  const excerpt = raw.slice(start, start + MAX_EXCERPT);
  const count = (/** @type {string} */ field) => {
    const matches = [...report.matchAll(new RegExp("^# " + field + " (\\d+)$", "gm"))];
    return matches.length === 1 ? Number(matches[0][1]) : -1;
  };
  const passed = count("pass"), failed = count("fail"), skipped = count("skipped"), cancelled = count("cancelled"), todo = count("todo");
  const complete = !!report && [passed, failed, skipped, cancelled, todo].every(n => n >= 0)
    && passed + failed + skipped + cancelled + todo === count("tests") && /^# duration_ms [\d.]+$/m.test(report);
  // The runner can count simply loading an empty file as a passing test.
  // Keep file-only results distinct from verified named tests.
  if (!issue && code === 0 && complete && passed && !failed && !cancelled) {
    const names = [...report.matchAll(/^ok \d+ - (.+)$/gm)].map(m => m[1].replaceAll("\\", "/").replace(/^\.\//, ""));
    if (names.some(n => files.includes(n))) issue = "fileOnly";
  }
  return { issue, code, passed, failed, skipped, cancelled, todo, complete, excerpt,
    clipped: start > 0 || excerpt.length < raw.length, ok: !issue && code === 0 && complete && passed > 0 && !failed && !cancelled
      && unexpected < 0 };
}

/**
 * One non-interactive child. No inherited tokens, startup options or search path.
 * No child-process grant. Run tests in this one process so Stop targets the tests too.
 * @param {NonNullable<ReturnType<typeof testPlan>>} plan @param {AbortSignal} signal
 * @param {number} [timeout]
 * @returns {Promise<ReturnType<typeof testReport>>}
 */
function executeTests(plan, signal, timeout = DEADLINE) {
  if (signal.aborted) return Promise.resolve(testReport("", null, "stopped"));
  return new Promise(resolve => {
    /** @type {NodeJS.ProcessEnv} */
    const env = { NO_COLOR: "1" };
    if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
    /** @type {ReturnType<typeof spawn>} */
    let child;
    try {
      child = spawn(plan.program, plan.argv, {
        env, cwd: plan.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false,
      });
    } catch {
      resolve(testReport("", null, "start"));
      return;
    }
    let reason = "", finished = false, size = 0;
    /** @type {Buffer[]} */
    const out = [], err = [];
    const stop = (/** @type {string} */ why) => {
      if (reason || finished) return;
      reason = why;
      try { child.kill("SIGKILL"); } catch { /* the close/error event settles the call */ }
    };
    const abort = () => stop("stopped");
    const timer = setTimeout(() => stop("timeout"), timeout);
    signal.addEventListener("abort", abort, { once: true });
    for (const [stream, packets] of /** @type {const} */ ([[child.stdout, out], [child.stderr, err]])) {
      stream?.on("data", (/** @type {Buffer} */ buffer) => {
        if (finished || reason) return;
        size += buffer.length;
        if (size > MAX_BYTES) { stop("limit"); return; }
        packets.push(buffer);
      });
      stream?.on("error", () => stop("capture"));
    }
    const finish = (/** @type {number|null} */ code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(testReport(Buffer.concat(out).toString() + "\n" + Buffer.concat(err).toString(), code, reason, plan.files));
    };
    child.once("error", () => {
      reason ||= "start";
      // No running child to wait for on a failed start. A later close is harmless.
      if (!child.pid) finish(null);
    });
    child.once("close", finish);
  });
}

/**
 * Per-window, per-chat. A changed test requires another confirmation even for identical arguments.
 * Keys include the executable, working directory and recipient. Nothing is written to disk.
 */
class TestPermissions {
  constructor() {
    /** @type {Map<string, Map<string, string>>} */
    this.chats = new Map();
  }
  /** @param {string} chat @param {{key:string,stamp:string}} plan */
  allows(chat, plan) {
    const grants = this.chats.get(chat);
    if (!grants || !grants.has(plan.key)) return false;
    if (grants.get(plan.key) === plan.stamp) return true;
    this.revoke(chat, plan);
    return false;
  }
  /** @param {string} chat @param {{key:string}} plan */
  revoke(chat, plan) {
    const grants = this.chats.get(chat);
    if (grants?.delete(plan.key) && !grants.size) this.chats.delete(chat);
  }
  /** @param {string} chat @param {{key:string,stamp:string}} plan */
  remember(chat, plan) {
    if (!this.chats.has(chat)) this.chats.set(chat, new Map());
    const grants = /** @type {Map<string,string>} */ (this.chats.get(chat));
    grants.set(plan.key, plan.stamp);
    if (grants.size > 16) grants.delete([...grants.keys()][0]);
    if (this.chats.size > 64) this.chats.delete([...this.chats.keys()][0]);
  }
  /** @param {string} chat */
  count(chat) { return this.chats.get(chat)?.size || 0; }
  /** @param {string} [chat] */
  forget(chat) {
    if (chat === undefined) this.chats.clear();
    else this.chats.delete(chat);
  }
}

module.exports = { testFiles, testArgsProblem, testPlan, testReport, executeTests, trustedRuntime, TestPermissions };
