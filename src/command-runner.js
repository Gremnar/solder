// @ts-check
"use strict";
/**
 * One approved workspace command: a program and its arguments, started directly. No shell reads a command line.
 * Trusted lookups, a small environment and identity checks limit accidents in trusted code. They are not a sandbox.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { stripVTControlCharacters } = require("node:util");

const win = process.platform === "win32";
const DEADLINE = 600_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_EXCERPT = 6000;
const HEAD = 2000;
const GAP = "\n[... output omitted ...]\n";
/** Where a failing command's long output first says what failed in its middle: how much is kept of the output's
 * start, of the lines just before that place and of the output's end. What follows that place has the rest. */
const START = 800, BEFORE = 300, END = 2400;
/** Only this much of each end of the output is cleaned, so a flood costs no more than a page. */
const WINDOW = 64 * 1024;
/** After the command's own exit, how long output held open by something it started must stay quiet. */
const GRACE = 1000;
/** After a stop, how long to wait for the output to close. */
const SETTLE = 5000;
const MAX_HASHED = 1024 * 1024;
const hash = (/** @type {string|Buffer} */ data) => crypto.createHash("sha256").update(data).digest("hex");

/** Text nobody can see or tell apart on the approval card: controls, format marks, lone surrogates, odd spaces. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[^\S ]/u;
const DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/;
const ABSOLUTE = win ? /^[a-z]:[\\/]/i : /^\//;
/** Words that mean the same unquoted in PowerShell and a POSIX shell. Everything else is shown quoted. */
const BARE = /^(?:\.{1,2}|(?:\.{0,2}\/|[A-Za-z_])[\w./:=+-]*|--|-[A-Za-z][\w-]*|--[A-Za-z][\w-]*(?:=[\w./:+-]*)?)$/;

/** cmd reads its arguments as a command line, which no argument list survives. The others raise privileges. */
const REFUSED = /^(?:cmd|sudo|su|doas|pkexec|runas|gsudo)$/;
/** Programs whose first argument can be a saved script. */
const RUNNER = /^(?:node|python(?:3(?:\.\d+)?)?|py|bash|sh)$/;
const POWERSHELL = /^(?:pwsh|powershell)$/;
const SHELL = /^(?:bash|sh)$/;
/**
 * Which of a remembered PowerShell, bash or sh command's words the tool reads as a pattern before it opens a file, so
 * it could lead to another file than the one stamped. PowerShell reads -File's path as a wildcard pattern, and a script
 * may hand its arguments to -Path, which does too: with a1.ps1 beside it, `-File a[1].ps1` runs a1.ps1 ("*" and "?" are
 * no part of a saved file's name already, and a "]" with no "[" before it is part of the name). Both drop a backtick
 * that comes before a backtick, "[" or "]", so -File a`]b.ps1 runs a]b.ps1 and a``b.ps1 runs a`b.ps1: no saved name
 * needs one, so a word holding a backtick asks. -Path reads a "~" at the start as the home folder, so a word, or a
 * flag's value, that starts with one asks.
 *
 * Node.js hands bash.exe or sh.exe a word with a space, a tab or a double quote quoted whole, which Git Bash's runtime
 * takes as written. Any other word it reads as a pattern when it holds one of `?*['(){}` or starts with "~": it expands
 * wildcards and braces, drops quotes, reads a "~" as the home folder and takes a backslash as an escape, so `run[1].sh`
 * runs run1.sh, `q'1'.txt` reads q1.txt and `sub\x(1).txt` reads subx(1).txt. Parentheses and a "}" change nothing by
 * themselves. It reads a word that starts with "@" as a file of more words, put in its place: `bash @check` runs the
 * words in check, which nothing stamps, not the saved file @check.
 */
const PATTERNED = {
  powershell: (/** @type {string} */ word) => /[[`]|^(?:-[^=]*=)?~/.test(word),
  shell: (/** @type {string} */ word) => word !== "" && !/[ \t"]/.test(word)
    && (/[[*?{']|^[~@]/.test(word) || (word.includes("\\") && /[()}]/.test(word))),
};
/** What cmd.exe starts from its current folder, before it looks on the search path, for a program a script line names
 * without a folder (PATHEXT's endings), and what Windows and Node.js start from there too (.exe and .com). */
const STARTED = /\.(?:bat|cmd|com|exe)$/i;
/** Python, which looks for a module first in the folder it puts at the front of its path. */
const PYTHON = /^(?:python(?:3(?:\.\d+)?)?|py)$/;
/** A file Python imports a module from: source, bytecode or an extension (`json.py`, `json.cp314-win_amd64.pyd`). */
const MODULE_FILE = /\.(?:py|pyw|pyc|pyd)$/i;
/** A folder name Python's import statement can name (Python's names take letters of any script), and the files that
 * make such a folder a package. A folder with none of them is read only as a namespace, which never takes a module's
 * place. */
const IDENTIFIER = /^[\p{XID_Start}_]\p{XID_Continue}*$/u;
const INITS = ["__init__.py", "__init__.pyw", "__init__.pyc", "__init__.pyd"];
/** A module file's name as Python matches it: the name in its case, and on Windows the ending after its first dot in
 * any case. So `Json.py` never stands in for json, and `json.PY` does. @param {string} name */
const moduleName = name => {
  const dot = name.indexOf(".");
  return win && dot >= 0 ? name.slice(0, dot) + name.slice(dot).toLowerCase() : name;
};
/** How many entries the folders whose names a plan stamps (and obj) may hold together before the command asks
 * instead: a folder past it is never read in part. Reading them costs about a microsecond each. */
const NAMES_BUDGET = 16384;
/** How many package markers a plan may look for, each a lookup of its own, before the command asks instead: a folder
 * with no marker costs four. */
const PROBES_BUDGET = 1024;
/** Whether a word goes up a ".." after naming a folder (`link/../x`, `a\..\x`). Git Bash follows a link before it goes
 * up, so it reaches the file beside the link's target, where Solder, Node.js, Python and PowerShell read the name and
 * stay in the folder that holds the link. A ".." that starts the word goes up from the run folder, whose folders are
 * real. Such a word is looked at further (`straight`, in the plan). @param {string} word */
function climbs(word) {
  let named = false;
  for (const part of word.split(/[\\/]/)) {
    if (part === "..") { if (named) return true; } else if (part && part !== ".") named = true;
  }
  return false;
}
/**
 * Files in the run folder and above it, up to the working folder, that decide what a named command does. cargo's
 * include rustup's toolchain file, which picks the cargo and compiler that run (by name, or any folder's by path).
 * dotnet's include the central package versions and NuGet's settings (nuget.config, NuGet.config or NuGet.Config),
 * which decide which packages restore and so what code a build or test runs; Directory.Build.rsp and MSBuild.rsp, whose
 * words MSBuild reads as more of its command line; every file it may build when none is named (an extension ending in
 * "proj", a solution or a solution filter) and the .user file it imports beside a project (App.csproj.user); and what a
 * solution's build imports (Directory.Solution.props and .targets, and before.<name>.sln.targets and after.<name>...).
 */
const MANIFESTS = new Map([
  ["node", /^package\.json$/i],
  ["npm", /^(?:package\.json|\.npmrc)$/i],
  ["npx", /^(?:package\.json|\.npmrc)$/i],
  ["cargo", /^(?:Cargo\.toml|build\.rs|rust-toolchain(?:\.toml)?)$/i],
  ["go", /^go\.(?:mod|work)$/i],
  ["dotnet", /\.(?:sln[xf]?|[^.]*proj(?:\.user)?)$|^(?:global\.json|MSBuild\.rsp|Directory\.(?:Build\.(?:props|targets|rsp)|Packages\.props|Solution\.(?:props|targets))|nuget\.config|(?:before|after)\..+\.slnx?\.targets)$/i],
  ["pytest", /^(?:pyproject\.toml|\.?pytest\.(?:ini|toml)|tox\.ini|setup\.cfg|conftest\.py)$/i],
]);
/** What pytest reads from a test file's folder and those above it: pytest 9 reads pytest.toml and .pytest.toml first. */
const PYTEST_FILES = ["conftest.py", "pytest.toml", ".pytest.toml", "pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"];
/** pytest's common options that take no value, so a word after them can be a target. The only options a remembered
 * pytest or unittest run may carry. */
const FLAGS = /^(?:-[qvxsl]+|--(?:quiet|verbose|exitfirst|showlocals|lf|last-failed|ff|failed-first|sw|stepwise|nf|new-first|no-header|strict-markers|disable-warnings|runxfail))$/;
/**
 * A plain value, the only kind a remembered command's options may take: ASCII letters, digits and "_" at both ends,
 * and between them only those, ".", "-" and "+". It is no flag, response file (`@x`) or switch (`/p:`), names no path,
 * drive or stream (no separator, no colon, no dot or space at the end, which Windows drops), and holds nothing a tool
 * splits a value at (";", ",", "=", a space). `more` is what a few options' values may also hold between the ends.
 * @param {string} [more] another alternative for the middle */
const shape = (more = "") => new RegExp(String.raw`^[A-Za-z0-9_](?:(?:[A-Za-z0-9_.+-]${more})*[A-Za-z0-9_])?$`);
const PLAIN = shape();
/** cargo's features and go's build tags: names with a comma between them. */
const NAMES = shape("|,");
/** clippy's lint names: a tool's lints are `tool::name`. */
const LINT = shape("|::");
/** dotnet test's filter: a property, an operator (=, !=, ~ or !~) and a value, joined by | and &, and grouped in
 * parentheses. dotnet gives MSBuild the whole filter as one property's value: none of these characters splits it. */
const FILTER = shape("|[=!~|&()]");
/** dotnet test's filter as people write it: the same, with spaces between its parts and a parenthesis at either end,
 * which vstest reads (`Name=A | Name=B`, `(Category=Unit)`). The whole value still reaches MSBuild as the one property.
 * A leading "!" isn't vstest's syntax, so it asks. */
const WRITTEN_FILTER = /^[A-Za-z0-9_(](?:[A-Za-z0-9_.+=!~|&() -]*[A-Za-z0-9_)])?$/;
/** go test's -run, -skip and -bench: a regular expression the test binary matches test names with, split at "/" for
 * subtests (`^TestX$`, `TestA|TestB`, `.`, `TestX/sub`). go reads no file, setting or option from it. Letters, digits,
 * "_" and `. - + ^ $ | * ? ( ) [ ] /`, not starting with "-". */
const PATTERN = /^[A-Za-z0-9_.+^$|*?()[\]/][A-Za-z0-9_.+^$|*?()[\]/-]*$/;
/** go test's -cpu: GOMAXPROCS values, numbers with a comma between them. */
const CPUS = /^[0-9]+(?:,[0-9]+)+$/;
/** A Rust test's name for libtest, which matches it against test names: names joined by "::" (`tests::slow`). Never
 * a drive (`C::x`). */
const TEST_NAME = new RegExp(String.raw`^(?![A-Za-z]:)` + LINT.source.slice(1));
/** One plain name, as `shape` has it, for building the sets below. */
const PART = String.raw`[A-Za-z0-9_](?:[A-Za-z0-9_.+-]*[A-Za-z0-9_])?`;
/** cargo's -p and --package as name@version, which cargo matches against the packages it has resolved. */
const PACKAGE = new RegExp(`^${PART}@[0-9](?:[A-Za-z0-9_.+-]*[A-Za-z0-9_])?$`);
/** A script's comma list: plain names with a comma between them, each checked as a word of its own. */
const LIST = new RegExp(`^${PART}(?:,${PART})+$`);
/**
 * The options a remembered cargo, go, dotnet or npm check may carry, by kind, or by kind and verb (`go test`), which
 * comes first: `flags` take no value and are written exactly, and `valued` take a plain value (see `plainValue`), as the
 * next word or after "=" (or, for `attached`, in the same word, as `-p name` may be `-pname`). `more` names the options
 * whose value may also take another shape, and which. None names a file, folder, configuration or program. Any other
 * option makes the command ask each time.
 * @typedef {{flags: RegExp, valued: RegExp, attached?: RegExp, more?: [RegExp, RegExp][]}} OptionSet
 * @type {OptionSet}
 */
const GO = { flags: /^-(?:v|race|short|cover|failfast|json|benchmem)$/, valued: /^-(?:run|skip|count|timeout|parallel|p|tags|bench|benchtime|cpu|shuffle|covermode)$/,
  more: [[/^-tags$/, NAMES]] };
/** @type {OptionSet} */
const DOTNET = { flags: /^--(?:no-restore|no-build|no-dependencies|no-incremental|nologo)$/, valued: /^(?:-[cfv]|--(?:configuration|framework|verbosity))$/ };
/** @type {Map<string, OptionSet>} */
const CHECK_OPTIONS = new Map([
  ["cargo", {
    flags: /^(?:-[qvr]+|--(?:quiet|verbose|release|workspace|all|lib|bins|tests|benches|examples|all-targets|doc|no-run|no-fail-fast|all-features|no-default-features|locked|frozen|offline|keep-going|ignore-rust-version))$/,
    valued: /^(?:-[pFj]|--(?:package|exclude|bin|test|example|bench|features|jobs|profile|message-format|color))$/,
    attached: /^-[pFj]./,
    more: [[/^(?:-F|--features)$/, NAMES], [/^(?:-p|--package)$/, PACKAGE]],
  }],
  ["go", GO],
  ["go test", { ...GO, more: [...(GO.more || []), [/^-(?:run|skip|bench)$/, PATTERN], [/^-cpu$/, CPUS]] }],
  ["dotnet", DOTNET],
  // --filter is test's own: dotnet build hands it to MSBuild, which knows no such switch.
  ["dotnet test", { ...DOTNET, valued: /^(?:-[cfv]|--(?:configuration|framework|verbosity|filter))$/,
    more: [[/^--filter$/, FILTER], [/^--filter$/, WRITTEN_FILTER]] }],
  ["npm", { flags: /^(?:-s|--silent|--if-present)$/, valued: /^(?!)/ }],
]);
/** What a remembered `cargo clippy` may pass the compiler after "--": lint levels only. @type {OptionSet} */
const LINT_OPTIONS = { flags: /^(?!)/, valued: /^(?:-[DWAF]|--(?:deny|warn|allow|forbid|force-warn|cap-lints))$/, attached: /^-[DWAF]./,
  more: [[/^(?:-[DWAF]|--(?:deny|warn|allow|forbid|force-warn))$/, LINT]] };
/** What a remembered `cargo test` may pass the test binary after "--": libtest's own options and test names to match,
 * never a log file or an unstable option. @type {OptionSet} */
const LIBTEST_OPTIONS = {
  flags: /^(?:-q|--(?:quiet|include-ignored|ignored|exact|nocapture|no-capture|show-output|list|test|bench|fail-fast|force-run-in-process|exclude-should-panic|report-time|shuffle))$/,
  valued: /^--(?:test-threads|skip|color|format|shuffle-seed)$/,
  more: [[/^--skip$/, TEST_NAME]],
};
/** After npm's "--" the script's own words: saved files only. @type {OptionSet} */
const NO_OPTIONS = { flags: /^(?!)/, valued: /^(?!)/ };
/** Whether `value` is a plain value (`shape`) of at most 256 characters, or for option `name` of `set`, one of the
 * option's own other shapes. A word cargo would read as a flag (when its option's value is optional) is none, nor
 * is anything else a check could take for more than a name.
 * @param {string | undefined} value @param {OptionSet} [set] @param {string} [name] */
const plainValue = (value, set, name = "") => typeof value === "string" && value.length <= 256
  && (PLAIN.test(value) || !!set?.more?.some(([names, more]) => names.test(name) && more.test(value)));
/** Common checks that may repeat, by their first argument. */
const VERBS = new Map([
  ["npm", /^(?:test|t|run|run-script)$/],
  ["cargo", /^(?:test|check|build|clippy)$/],
  ["go", /^(?:test|vet|build)$/],
  ["dotnet", /^(?:test|build)$/],
  ["pytest", /^/],
]);
const CHECK = /^(?:test|lint|build|check|typecheck|compile|verify)(?:[:._-][\w:.-]*)?$/;
/** How many files and folders a remembered go check's "/..." may read through before it asks instead. */
const GO_BUDGET = 20000;
/** How many folders it may list. One costs about 70 microseconds on a warm local disk (with 8 files in each), and a run
 * plans twice, so 500 keep both plans under 100 ms there; a larger or slower tree asks instead of holding the window. */
const GO_FOLDERS = 500;

const INDENT = String.raw`(?:[ \t]|\x1b\[[0-9;]{0,16}m){0,80}`;
/** The start of the first line that begins, after indentation and colour, in one of the first ways or holds one of
 * the second. A result line that passed holds none, whatever its name mentions. Every part reads a bounded piece of
 * its line, so a long or odd log costs one pass.
 * @param {string[]} starts @param {string[]} within */
const lines = (starts, within) => new RegExp("^(?:" + INDENT + "(?:" + starts.join("|") + ")|(?!" + INDENT
  + String.raw`(?:ok\b|PASS(?:ED)?\b|[\u2714\u2713\u221a]|# Subtest:)).{0,400}?(?:` + within.join("|") + "))", "m");
/** How a failing command's output says what failed. What only test runners and compilers write comes first: a
 * failed check that is not marked TODO or SKIP, a traceback, an assertion, a compiler's or linter's error. A general
 * error line, which a check that passed may also print, counts when there is none of those. */
const SIGNS = [
  lines([String.raw`not ok\b(?!.{0,400}# ?(?:TODO|SKIP|todo|skip)\b)`, String.raw`Traceback \(most recent call last\)`,
    String.raw`error(?:\[\w{1,16}\]| [A-Z]{1,8}\d{1,6}):`, String.raw`\d{1,6}:\d{1,6} {1,12}error\b`, "npm (?:ERR!|error) ", "panic:",
    String.raw`[\u2716\u2717\u2718\u00d7\u274c] `],
  [String.raw`\b(?:FAIL(?:ED|URES?)?|AssertionError)\b`, String.raw`(?:[:)]| -) (?:fatal )?error(?::| [A-Z]{1,8}\d{1,6}:)`,
    String.raw`\bpanicked at\b`]),
  lines(["(?:fatal )?error:", "fatal:", "Failed "], [String.raw`\bERRORS?\b`, String.raw`(?:Error|Exception)(?::| \[)`]),
];

/** What the child may know of this session. Nothing else is copied, so tokens and startup options stay behind. */
const PASS = win
  ? ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
    "ProgramData", "ALLUSERSPROFILE", "PUBLIC", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles",
    "CommonProgramFiles(x86)", "CommonProgramW6432", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "OS", "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS"]
  : ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"];
/** Where toolchains are installed: kept only as a local folder outside the project. */
const HOMES = ["JAVA_HOME", "GOROOT", "GOPATH", "CARGO_HOME", "RUSTUP_HOME", "DOTNET_ROOT"];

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

/** @param {string} full */
function identity(full) {
  const s = fs.statSync(full, { bigint: true });
  return [s.dev, s.ino, s.birthtimeNs].map(String);
}

/** A regular local file by where it really is, its identity, size and times. @param {string} file */
function fileStamp(file) {
  const real = fs.realpathSync.native(file), s = fs.statSync(real, { bigint: true });
  if (!localPath(real) || !s.isFile()) throw new Error("Not a local file");
  return [real, ...[s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].map(String)];
}

/** One folder or file name. @param {string} part */
const plain = part => !!part && !/[\\/:*?"<>|]/.test(part) && !UNSEEN.test(part) && !/^ |[ .]$/.test(part) && !DEVICE.test(part);

/** Names below a folder, with forward slashes. No absolute paths, drives, parents, streams or devices.
 * @param {any} name @returns {string[] | null} */
function below(name) {
  if (typeof name !== "string" || name.length > 240) return null;
  const rest = name.replace(/^\.(?:\/|$)/, "").replace(/(?<=[^/])\/$/, "");
  const parts = rest ? rest.split("/") : [];
  return parts.every(plain) ? parts : null;
}

/** A program named by its full local path. @param {string} name */
function absolute(name) {
  const full = path.resolve(name);
  return name.length <= 240 && localPath(full) && full.slice(path.parse(full).root.length).split(path.sep).every(plain) ? full : "";
}

/**
 * Exact JSON only: a program, its arguments and an optional folder. No command line, environment, input or time limit.
 * The program is a bare name (looked up on the trusted search path), a path below the run folder written with at
 * least one forward slash, or a full local path.
 * @param {any} args @returns {boolean}
 */
function validCommand(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).some(k => k !== "program" && k !== "args" && k !== "cwd")) return false;
  const { program, args: list, cwd } = args;
  if (typeof program !== "string" || !Array.isArray(list) || list.length > 64
    || list.some(a => typeof a !== "string" || UNSEEN.test(a)) || list.join(" ").length > 4000
    || (cwd !== undefined && !below(cwd))) return false;
  if (ABSOLUTE.test(program)) return !!absolute(program);
  return program.includes("/") ? !program.endsWith("/") && !!below(program)?.length
    : NAME.test(program) && !DEVICE.test(program) && !program.endsWith(".");
}

/** @param {NodeJS.ProcessEnv} env @param {string} name */
const read = (env, name) => env[win ? Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase()) ?? name : name];

/**
 * The search path's folders that are absolute, local, present and outside every project folder, in their order.
 * A bare program name is looked up only here, and the child searches only here too.
 * @param {NodeJS.ProcessEnv} env @param {string[]} roots
 */
function trustedPath(env, roots) {
  /** @type {string[]} */
  const dirs = [];
  const seen = new Set();
  for (const raw of String(read(env, "PATH") ?? "").split(path.delimiter).slice(0, 256)) {
    const dir = ABSOLUTE.test(raw) ? path.resolve(raw) : "";
    const id = win ? dir.toLowerCase() : dir;
    if (!localPath(dir) || seen.has(id)) continue;
    seen.add(id);
    try {
      const real = fs.realpathSync.native(dir);
      if (fs.statSync(real).isDirectory() && !roots.some(folder => under(dir, folder) || under(real, folder))) dirs.push(dir);
    } catch { /* A missing folder holds no programs. */ }
  }
  return dirs;
}

/**
 * The first match decides, as in a terminal, so a batch file found first is never passed over for a later program.
 * The current folder is never searched.
 * @param {string} name @param {string[]} dirs
 */
function lookup(name, dirs) {
  const names = !win || /\.(?:exe|com)$/i.test(name) ? [name] : [".com", ".exe", ".bat", ".cmd"].map(ext => name + ext);
  for (const dir of dirs) {
    for (const file of names.map(n => path.join(dir, n))) {
      try {
        if (win ? fs.lstatSync(file) : (fs.accessSync(file, fs.constants.X_OK), fs.statSync(file).isFile())) return file;
      } catch { /* Not in this folder. */ }
    }
  }
  return "";
}

/** A program's name as the refused list says it: on Windows in any case, without .exe or .com. @param {string} file */
const programName = file => win ? path.basename(file).toLowerCase().replace(/\.(?:exe|com)$/, "") : path.basename(file);

/**
 * A program found by its bare name as a command finds one: on the trusted search path only, never in the current
 * folder or a project, a local file that starts without a shell, whose real path is outside the projects too.
 * "" when there's none. @param {string} name @param {string[]} folders @param {NodeJS.ProcessEnv} [env]
 */
function trustedProgram(name, folders, env = process.env) {
  if (!NAME.test(name) || DEVICE.test(name) || REFUSED.test(programName(name))) return "";
  const roots = [];
  for (const folder of folders) {
    roots.push(folder);
    try { roots.push(fs.realpathSync.native(folder)); } catch { /* Not there. */ }
  }
  const found = lookup(win && !/\.(?:exe|com)$/i.test(name) ? name + ".exe" : name, trustedPath(env, roots));
  try {
    const real = found && fileStamp(found)[0];
    return real && !REFUSED.test(programName(real)) && !roots.some(folder => under(real, folder)) ? found : "";
  } catch { return ""; }
}

/** On Windows only .exe and .com start without a shell. @param {string} file */
function direct(file) {
  return !win || /\.(?:exe|com)$/i.test(file) ? file : [".com", ".exe"].map(ext => file + ext).find(f => fs.existsSync(f)) || "";
}

/** The system must start the file itself: a binary, or a script that names its interpreter. Anything else would
 * fall back to /bin/sh inside exec. @param {string} file */
function startable(file) {
  const fd = fs.openSync(file, "r"), head = Buffer.alloc(4);
  try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
  return /^(?:2321|7f454c46|feedfac[ef]|c[ef]faedfe|cafebabe|bebafeca)/.test(head.toString("hex"));
}

/** npm test, or npm run with a script that this folder's package.json defines and whose name says it checks.
 * @param {string} folder @param {string[]} list */
function npmCheck(folder, list) {
  const name = /^t(?:est)?$/.test(list[0]) ? "test" : list[1];
  if (!CHECK.test(name || "")) return false;
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8").replace(/^\ufeff/, "")).scripts;
    return !!scripts && Object.hasOwn(scripts, name) && typeof scripts[name] === "string";
  } catch { return false; }
}

/** Where a folder really is, links followed, even before it's made: its nearest existing folder's real path and the
 * rest. @param {string} folder */
function nearestReal(folder) {
  const rest = [];
  for (let at = folder; ; at = path.dirname(at)) {
    try { return path.join(fs.realpathSync.native(at), ...rest.reverse()); } catch (error) {
      if (/** @type {any} */ (error).code !== "ENOENT" || path.dirname(at) === at) throw error;
    }
    rest.push(path.basename(at));
  }
}

/** @param {NodeJS.ProcessEnv} env @param {string[]} dirs @param {string[]} roots */
function childEnv(env, dirs, roots) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of PASS) {
    const value = read(env, name);
    if (typeof value === "string" && value && value.length <= 1024 && !/[\x00-\x1f]/.test(value)) out[name] = value;
  }
  for (const name of HOMES) {
    const value = read(env, name);
    if (typeof value !== "string" || !localPath(value)) continue;
    try {
      const real = nearestReal(value);
      if (localPath(real) && !roots.some(folder => under(value, folder) || under(real, folder))) out[name] = value;
    } catch { /* No verified local toolchain home. */ }
  }
  // Always set, even when empty: Windows gives a child without one this session's whole search path.
  out[win ? "Path" : "PATH"] = dirs.join(path.delimiter);
  if (win) {
    out.PATHEXT = ".COM;.EXE;.BAT;.CMD";
    if (localPath(out.SystemRoot)) out.ComSpec = path.join(out.SystemRoot, "System32", "cmd.exe");
  }
  out.NO_COLOR = "1";
  // Python trusts a cached import whose source changed within the same second. Without new caches, a fix made
  // just after a failing run is read on the rerun.
  out.PYTHONDONTWRITEBYTECODE = "1";
  return out;
}

/** One word of the copyable display, as a literal in PowerShell or a POSIX shell. @param {string} word */
function quote(word, always = false) {
  if (!always && BARE.test(word)) return word;
  return win ? "'" + word.replace(/['\u2018-\u201b]/g, c => c + c) + "'" : "'" + word.replaceAll("'", "'\\''") + "'";
}

/**
 * Capture exactly what would start, for the approval card. Repeat under the project lock before the start and
 * compare the stamps.
 *
 * The key names the command: recipient, program and its identity, folders, arguments and environment. The stamp adds
 * the saved files the command names and the manifests that decide what it does. Code those files import may change.
 * Only a recognised check is repeatable: a script runner with a saved script, or a named sub-command of a build
 * tool. Anything else needs approval every time.
 *
 * scan says what the stamp rests on, for `startsOnce`: fixed stamps all but the scans of names and obj, whole says
 * whether those could be read whole, and parts holds what each read, null for one that couldn't be.
 *
 * With no plan the result is null, and reportProblem, when given, is told why once in one word for the caller's own
 * wording. It never gets a path or an error's text, and a plan tells it nothing. program: missing or unusable.
 * batch: a Windows batch launcher. folder: the working or run folder. unsaved: a named file or manifest has unsaved
 * edits. unsupported: a refused program such as cmd. other: anything else.
 *
 * @param {{cwd:string, binding:string, dirty:(file:string)=>boolean, env?:NodeJS.ProcessEnv, folders?:string[]}} context
 *   cwd is the active working folder. env stands in for this process's environment in tests. folders are further
 *   project and scratch folders whose programs must not be found by name.
 * @param {any} args
 * @param {(code:"program"|"batch"|"folder"|"unsaved"|"unsupported"|"other")=>void} [reportProblem]
 * @returns {{program:string, argv:string[], cwd:string, command:string, key:string, stamp:string, repeatable:boolean,
 *   env:Record<string,string>, scan:{fixed:string, whole:boolean, parts:Map<string, string|null>}} | null}
 */
function commandPlan({ cwd: root, binding, dirty, env = process.env, folders = [] }, args, reportProblem) {
  /** What stops the plan at this point. @type {"program"|"batch"|"folder"|"unsaved"|"unsupported"|"other"} */
  let problem = "other";
  const refuse = (code = problem) => {
    try { if (typeof reportProblem === "function") reportProblem(code); } catch { /* The refusal stands either way. */ }
    return null;
  };
  const batch = win && typeof args?.program === "string" && /\.(?:bat|cmd)$/i.test(args.program);
  if (!validCommand(args)) {
    const shaped = !!args && typeof args === "object" && !Array.isArray(args);
    return refuse(!shaped ? "other" : args.cwd !== undefined && !below(args.cwd) ? "folder" : batch ? "batch"
      : validCommand({ program: args.program, args: [] }) ? "other" : "program");
  }
  if (!binding || typeof binding !== "string" || typeof dirty !== "function" || !Array.isArray(folders)) return refuse();
  const tool = programName(args.program);
  // No other folder or path would make these run, so they are said before anything is looked up.
  if (REFUSED.test(tool)) return refuse("unsupported");
  if (batch) return refuse("batch");
  if (!localPath(root) || root === path.parse(root).root) return refuse("folder");
  try {
    problem = "folder";
    if (path.relative(fs.realpathSync.native(root), root)) return refuse();
    const parts = below(args.cwd ?? "") || [];
    let run = root;
    for (const part of parts) {
      run = path.join(run, part);
      if (fs.lstatSync(run).isSymbolicLink()) return refuse();
    }
    if (!fs.statSync(run).isDirectory() || path.relative(run, fs.realpathSync.native(run))) return refuse();
    problem = "other";
    const roots = [root];
    for (const folder of folders) {
      if (!localPath(folder)) return refuse();
      roots.push(folder);
      try { roots.push(fs.realpathSync.native(folder)); } catch { /* Not made yet. */ }
    }
    const dirs = trustedPath(env, roots);

    problem = "program";
    const fixed = ABSOLUTE.test(args.program);
    const named = fixed ? absolute(args.program) : args.program.includes("/") ? path.join(run, ...(below(args.program) || [])) : "";
    let program = named ? direct(named) : lookup(args.program, dirs);
    // What a terminal would start from this path is a batch file.
    if (win && named && !program && [".bat", ".cmd"].some(ext => fs.existsSync(named + ext))) return refuse("batch");
    /** @type {string[]} */
    const lead = [];
    if (win && /\.(?:bat|cmd)$/i.test(program)) {
      // npm's own launcher is a batch file. Start Node.js with npm's entry script instead, as that file would:
      // the Node.js beside it, or else the one on the search path.
      problem = "batch";
      const home = path.dirname(program), name = args.program.toLowerCase();
      if (name !== "npm" && name !== "npx") return refuse();
      lead.push(path.join(home, "node_modules", "npm", "bin", name + "-cli.js"));
      program = fs.existsSync(path.join(home, "node.exe")) ? path.join(home, "node.exe") : lookup("node.exe", dirs);
    }
    if (!program) return refuse();
    const runtime = [program, ...lead].map(fileStamp);
    if (REFUSED.test(programName(runtime[0][0]))) return refuse("unsupported");
    problem = "program";
    // A name finds only programs outside the projects. A path below the run folder stays inside the working folder.
    if (named ? !fixed && !under(runtime[0][0], root) : runtime.some(r => roots.some(folder => under(r[0], folder)))) return refuse();
    if (!win && (fs.accessSync(program, fs.constants.X_OK), !startable(runtime[0][0]))) return refuse();
    problem = "other";
    const list = /** @type {string[]} */ (args.args);
    const argv = [...lead, ...list];

    /** @type {Map<string, string>} */
    const files = new Map();
    // A saved file in the working folder that the command names. The process reads the copy on disk, so unsaved
    // edits stop the run.
    let listed = true;
    // Every name a path has below the working folder must be one Windows keeps as written (`plain`). Node.js reads "a."
    // and "a " as names of their own, which other programs on Windows read as "a", and "a:s" is a stream of "a".
    const asWritten = (/** @type {string} */ file) => {
      const rest = path.relative(root, file);
      return !rest || rest.split(path.sep).every(plain);
    };
    // A guess (a possible ending of short flags run together, or a part of a comma list) with unsaved edits asks.
    const saved = (/** @type {string} */ text, guess = false) => {
      if (!text || text.length > 1024 || /^-|[*?"<>|]/.test(text)
        || (win && text.replace(/^[a-z]:(?=[\\/])/i, "").includes(":"))) return false;
      const file = path.resolve(run, text);
      /** @type {fs.BigIntStats | undefined} */
      let stat;
      try { stat = under(file, root) && asWritten(file) ? fs.statSync(file, { bigint: true }) : undefined; } catch { /* Not a file. */ }
      if (!stat?.isFile()) return false;
      const real = fs.realpathSync.native(file);
      if (!under(real, root)) return listed = false;
      if (dirty(file) || dirty(real)) {
        if (guess) return listed = false;
        problem = "unsaved";
        throw new Error("Unsaved");
      }
      if (!files.has(file)) files.set(file, JSON.stringify([real,
        stat.size > MAX_HASHED ? [stat.size, stat.mtimeNs, stat.ino].join() : hash(fs.readFileSync(real))]));
      return true;
    };
    /** Names a folder holds that would change what runs if one were added, by what they are and the folder. Only the
     * names are stamped: what such a file does is the project's own code, as an imported file's is. @type {Map<string, string[]>} */
    const names = new Map();
    /** Whether the scans of names and obj below could read everything they look at, and what each part of them read:
     * a folder's names, an obj folder's imports, each import's stamp; null for one that couldn't be read whole.
     * @type {Map<string, string | null>} */
    const pieces = new Map();
    let whole = true;
    /** Each folder whose names a plan looks at is read once, with each entry's kind, by whichever needs it first: the
     * run folder's names serve its manifests, programs and modules alike. A folder that isn't there holds no names.
     * One that can't be read whole, or that takes the folders read past NAMES_BUDGET entries, has none listed (null).
     * @type {Map<string, fs.Dirent[] | null>} */
    const listings = new Map();
    /** How many more entries this plan may read for names. */
    let left = NAMES_BUDGET;
    /** A folder's id in this plan: its real path, which Windows gives in the case each name has on disk, or for one not
     * made yet its nearest folder's and the rest. So a folder named in another case, by a short name or through a link is
     * read once, and two whose names differ only in case, in a folder Windows treats case-sensitively (as WSL makes
     * them), stay two. One that can't be looked at goes by the name it was given, and for any reason but not being there
     * its names can't be read whole (`unknown`). @type {Map<string, string>} */
    const ids = new Map(), unknown = new Set();
    const folderId = (/** @type {string} */ dir) => {
      let id = ids.get(dir);
      if (id === undefined) {
        try { id = nearestReal(dir); } catch (error) {
          id = "?" + dir;
          if (!["ENOENT", "ENOTDIR"].includes(/** @type {any} */ (error)?.code)) unknown.add(id);
        }
        ids.set(dir, id);
      }
      return id;
    };
    /** @param {string} dir */
    const listing = dir => {
      const id = folderId(dir);
      let entries = listings.get(id);
      if (entries !== undefined) return entries;
      let handle;
      try { handle = fs.opendirSync(dir); } catch (error) {
        entries = ["ENOENT", "ENOTDIR"].includes(/** @type {any} */ (error)?.code) ? [] : null;
      }
      if (handle) {
        try {
          /** @type {fs.Dirent[]} */
          const all = [];
          for (let entry; (entry = handle.readSync());) {
            all.push(entry);
            if (--left < 0) throw new Error("Too many");
          }
          entries = all;
        } catch { entries = null; }
        try { handle.closeSync(); } catch { entries = null; }
      }
      listings.set(id, entries ?? null);
      return entries ?? null;
    };
    /** How many package markers this plan may still look for. */
    let probes = PROBES_BUDGET;
    /** Stamp, once, the names `keep` gives for the entries in `dir`, as the tool matches them (an empty name is none).
     * A folder that can't be listed, or a `keep` that fails, can't repeat.
     * @param {string} what @param {string} dir @param {(entry: fs.Dirent) => string} keep */
    const stampNames = (what, dir, keep) => {
      const id = what + " " + folderId(dir);
      if (names.has(id)) return;
      /** @type {string[]} */
      const kept = [];
      names.set(id, kept);
      const entries = unknown.has(folderId(dir)) ? null : listing(dir);
      let read = !!entries;
      if (entries) try {
        for (const entry of entries) {
          const name = keep(entry);
          if (name) kept.push(name);
        }
      } catch { read = false; }
      kept.sort();
      if (!read) whole = false;
      pieces.set(id, read ? hash(JSON.stringify(kept)) : null);
    };
    // cmd.exe looks in its current folder first for a program a script line names: npm runs its script line there in
    // the run folder, MSBuild its Exec in a project's folder, and any script may start a program by name through it,
    // or through Windows or Node.js, which try .exe and .com there too. So a node.cmd added beside package.json would
    // run in place of node. Such names in the run folder (and a named dotnet project's, below) are stamped, in lower
    // case as Windows matches them. A folder is no program.
    const programs = (/** @type {string} */ dir) => {
      if (win) stampNames("programs", dir, entry => !entry.isDirectory?.() && STARTED.test(entry.name) ? entry.name.toLowerCase() : "");
    };
    /** The folders whose names, and whose obj imports, a repeat depends on. They are read at the end, and only while
     * the rest of the plan says the command can be remembered: a command that asks anyway isn't scanned. */
    const scan = { programs: [run], modules: /** @type {string[]} */ ([]), imports: /** @type {string[]} */ ([]) };
    saved(program);
    const hits = list.map(a => {
      const value = /^--?[^=]+=(.+)$/.exec(a);
      if (value) saved(value[1]);
      return saved(a);
    });
    const kind = RUNNER.test(tool) && list[0] === "-m" && /^(?:pytest|unittest)$/.test(list[1]) ? "pytest" : tool;
    const manifests = MANIFESTS.get(kind);
    // Python looks for a module first in the folder at the front of its path, before the standard library and what is
    // installed: the run folder for `python -m`, a script's own folder, and for pytest a test file's folder or one
    // above it. A json.py or a unittest package added there would run in place of the real one, so the names of what
    // Python could import from such a folder are stamped. Their contents aren't: changing the project's own modules is
    // what a remembered check lets the model do. A module file is no folder; a package is a folder, or a link to one,
    // with a file Python reads as its marker, in any case. Markers are looked for only in a folder whose name Python can
    // import, and only PROBES_BUDGET times a plan. One that can't be looked at, or one more, leaves the list incomplete.
    const marked = (/** @type {string} */ folder) => INITS.some(init => {
      if (--probes < 0) throw new Error("Too many");
      return fs.statSync(path.join(folder, init), { throwIfNoEntry: false })?.isFile();
    });
    const candidate = (/** @type {fs.Dirent} */ entry) => !MODULE_FILE.test(entry.name) && !entry.isFile?.() && IDENTIFIER.test(entry.name);
    const modules = (/** @type {string} */ dir) => stampNames("modules", dir, entry => {
      if (MODULE_FILE.test(entry.name)) return entry.isDirectory?.() ? "" : moduleName(entry.name);
      return candidate(entry) && marked(path.join(dir, entry.name)) ? entry.name : "";
    });
    /** Whether the folders `modules` will look in hold no more folders a package could be than lookups are left, one each
     * at least: past that the command asks at once, before any is looked in. @param {string[]} dirs */
    const fewCandidates = dirs => {
      let count = 0;
      for (const dir of new Map(dirs.map(dir => [folderId(dir), dir])).values()) count += listing(dir)?.filter(candidate).length ?? 0;
      return count <= probes;
    };
    if (kind === "pytest" && RUNNER.test(tool)) scan.modules.push(run);
    else if (PYTHON.test(tool) && hits[0] === true) {
      const script = path.resolve(run, list[0]);
      scan.modules.push(path.dirname(script));
      try { scan.modules.push(path.dirname(fs.realpathSync.native(script))); } catch { whole = false; }
    }
    // A missing optional file contributes nothing until created. An unreadable or dangling link cannot repeat.
    const optional = (/** @type {string} */ file) => {
      if (fs.lstatSync(file, { throwIfNoEntry: false }) && !saved(file)) listed = false;
    };
    // go's packages, named by a local path (".", "..", "./…", "../…") or a full one, perhaps ending in "/..." for every
    // package below it. Their folder must be inside the working folder once links are followed, through its nearest
    // existing folder, and nothing go reads there or below a "/..." may be a link or anything odd: go 1.23 and later on
    // Windows walks into junctions. Names go skips (".x", "_x", testdata) don't count. An import path that isn't local
    // (`fmt`, `all`, `example.com/x`) is found through the module, GOPATH or GOROOT, outside the working folder, and a
    // "..." anywhere but as a whole last part matches names nothing here lists. A folder named as Windows wouldn't keep
    // it (`asWritten`), too much to read, or any error, asks. `goPackage` checks a package's name and where it leads,
    // and gives its folder; `goFolders` reads that folder, and below it for "/...".
    /** @param {string} word @returns {{dir: string, all: boolean} | undefined} */
    const goPackage = word => {
      try {
        const slashed = win ? word.replace(/\\/g, "/") : word;
        if (!/^\.\.?(?:\/|$)/.test(slashed) && !path.isAbsolute(word)) return;
        const all = /(?:^|\/)\.\.\.$/.test(slashed), fixed = all ? slashed.slice(0, -3) || "." : slashed;
        const dir = path.resolve(run, fixed);
        if (fixed.includes("...") || !under(dir, root) || !asWritten(dir) || !under(nearestReal(dir), root)) return;
        return { dir, all };
      } catch { return; }
    };
    /** @param {{dir: string, all: boolean}} found */
    const goFolders = ({ dir, all }) => {
      try {
        const stat = fs.statSync(dir, { throwIfNoEntry: false });
        if (!stat) return true;
        if (!stat.isDirectory()) return false;
        const dirs = [dir];
        for (let at = 0, budget = GO_BUDGET; at < dirs.length; at++) {
          const entries = fs.readdirSync(dirs[at], { withFileTypes: true });
          if ((budget -= entries.length) < 0) return false;
          for (const entry of entries) {
            if (/^[._]|^testdata$/.test(entry.name)) continue;
            if (entry.isDirectory()) { if (all && dirs.push(path.join(dirs[at], entry.name)) > GO_FOLDERS) return false; }
            else if (!entry.isFile()) return false;
          }
        }
        return true;
      } catch { return false; }
    };
    // Every manifest is stamped even once the command can't repeat: the approval card's plan must still match at the
    // start. Only a folder too big to list ends the walk.
    const walked = new Set();
    /** Stamp the manifests in each folder from `from` up to the working folder that no walk has listed yet.
     * @param {string} from @param {RegExp} names */
    const walk = (from, names) => {
      for (let dir = from, budget = 4096; budget >= 0 && under(dir, root) && !walked.has(dir); dir = path.dirname(dir)) {
        walked.add(dir);
        // A folder this plan has read whole already under another name, in another case or through a link, isn't read
        // again: its entries are the same, and its files are stamped under this name too.
        const known = listings.get(folderId(dir));
        const entries = known ? null : fs.opendirSync(dir);
        // A folder read whole is kept for the names stamped below, so it isn't read again.
        /** @type {fs.Dirent[] | null} */
        let seen = [];
        try {
          for (let at = 0, entry; ;) {
            if (budget < 0) { seen = null; break; }
            if (!(entry = known ? known[at++] : /** @type {fs.Dir} */ (entries).readSync())) break;
            seen?.push(entry);
            if (!budget--) listed = false;
            else if (names.test(entry.name) && !saved(path.join(dir, entry.name))) listed = false;
          }
        } finally { entries?.closeSync(); }
        if (seen && !listings.has(folderId(dir))) listings.set(folderId(dir), (left -= seen.length) >= 0 ? seen : null);
        if (kind === "cargo") {
          optional(path.join(dir, ".cargo", "config.toml"));
          optional(path.join(dir, ".cargo", "config"));
        }
      }
    };
    if (manifests) walk(run, manifests);
    // npm puts the node_modules\.bin of the package's folder, and of each folder above it, first on its script line's
    // search path, where cmd.exe would start a node.cmd written there in place of node. Their program names are stamped
    // too, from the run folder up to the workspace folder that holds the working folder (the outermost, when they nest):
    // the model can make one anywhere in it without being asked, by moving a folder that holds a .bin to node_modules.
    // Each folder above the run folder costs one more listing, counted in NAMES_BUDGET; above the workspace folder the
    // model can't write without asking. An install that adds or removes such a program asks once more.
    if (kind === "npm") {
      let top = root;
      for (const folder of folders) if (under(top, folder)) top = folder;
      for (let dir = run; under(dir, top); dir = path.dirname(dir)) {
        scan.programs.push(path.join(dir, "node_modules", ".bin"));
        if (path.dirname(dir) === dir) break;
      }
    }
    // MSBuild imports every <project file>.*.props and .targets in a project's obj folder, so a target written there
    // runs under the next build. NuGet writes its own there on a restore, the same again when what it restores hasn't
    // changed, so their contents keep the stamp. Those in the run folder's obj (and a named project's, below) are
    // stamped; the rest of obj, the restore's results and the build's output, is no import.
    // A failure to read obj or a file in it leaves the list incomplete, so the command asks; it never stops it. One with
    // unsaved edits in the editor is noted: it stops a command that would otherwise be remembered (below), as an unsaved
    // project file does, since MSBuild reads the copy on disk.
    let unsaved = false;
    const imported = new Set();
    const imports = (/** @type {string} */ dir) => {
      const obj = path.join(dir, "obj"), id = folderId(obj);
      if (imported.has(id)) return;
      imported.add(id);
      const entries = unknown.has(id) ? null : listing(obj);
      if (!entries) { whole = false; pieces.set("imports " + id, null); return; }
      // MSBuild's imports match files only, in any case.
      const found = entries.filter(entry => !entry.isDirectory?.() && /\.(?:props|targets)$/i.test(entry.name));
      pieces.set("imports " + id, JSON.stringify(found.map(entry => entry.name).sort()));
      for (const entry of found) {
        const file = path.join(obj, entry.name);
        /** The import's stamp, or what it is instead of one; null when it couldn't be read. @type {string | null} */
        let part = null;
        try {
          if (saved(file)) part = files.get(file) ?? null;
          else {
            whole = false;
            // One that leads outside is known for what it is; one that couldn't be looked at isn't.
            try { if (!under(fs.realpathSync.native(file), root)) part = "outside"; } catch { /* Not known. */ }
          }
        } catch {
          if (problem === "unsaved") { unsaved = true; problem = "other"; part = "unsaved"; } else whole = false;
        }
        pieces.set("import " + path.join(id, entry.name), part);
      }
    };
    if (kind === "dotnet") scan.imports.push(run);
    if (kind === "pytest") {
      // A run repeats only when it names its test files and carries no option but the flags in FLAGS: a folder, or no
      // target at all, collects files nothing stamps, and any other option, written apart or attached (`-c../x.ini`,
      // `--rootdir=cfg`, `-o addopts=…`), can name a configuration, folder or plugin that nothing here checks. A word
      // after an option that may take a value is no target of its own. Every other word must be a saved test file: a
      // word that names none can be a module name (`sub.evil`), and pytest reads `@file` as more arguments. Each
      // imports the file by a module name made from its path, unittest from its folders and name joined by dots,
      // pytest from its name, so a dot elsewhere than before "py" names another module, which a folder with that
      // name, perhaps a link, would hold. As with the manifests, a target that can't repeat doesn't end the stamping.
      const seen = new Set();
      const words = RUNNER.test(tool) ? list.slice(2) : list;
      const unittest = RUNNER.test(tool) && list[1] === "unittest";
      let named = false;
      for (const [at, arg] of words.entries()) {
        if (arg.startsWith("-")) {
          if (!FLAGS.test(arg)) listed = false;
          continue;
        }
        const valued = at > 0 && /^-[^=]*$/.test(words[at - 1]) && !FLAGS.test(words[at - 1]);
        const target = path.resolve(run, unittest ? arg : arg.split("::", 1)[0]);
        if (arg.startsWith("@") || !under(target, root)) { listed = false; continue; }
        const stat = fs.statSync(target, { throwIfNoEntry: false });
        if (!stat) { listed = false; continue; }
        const real = fs.realpathSync.native(target);
        if (!under(real, root)) { listed = false; continue; }
        if (!stat.isFile() || !/^[^.]+\.py$/i.test(unittest ? path.relative(run, target) : path.basename(target))) listed = false;
        else if (!saved(target)) listed = false;
        else if (!valued) named = true;
        for (const name of [target, real]) {
          let dir = stat.isDirectory() ? name : path.dirname(name);
          while (path.relative(root, dir) && !seen.has(dir)) {
            seen.add(dir);
            for (const file of PYTEST_FILES) optional(path.join(dir, file));
            dir = path.dirname(dir);
          }
          // pytest puts a test file's folder, or the first above it without __init__.py, at the front of Python's path.
          if (!unittest) for (let at = stat.isDirectory() ? name : path.dirname(name); under(at, root); at = path.dirname(at)) scan.modules.push(at);
        }
      }
      if (!named) listed = false;
    }
    const options = CHECK_OPTIONS.get(kind + " " + list[0]) ?? CHECK_OPTIONS.get(kind);
    if (options && VERBS.get(kind)?.test(list[0] ?? "")) {
      // A remembered check repeats only when every word after the verb is accounted for: a flag in CHECK_OPTIONS
      // written exactly, or an option there with a plain value (`plainValue`) after "=" or as the next word. Any other
      // option (`--config`, `--manifest-path`, `-C`, `-Z`, `--target`, go's `-modfile` and `-exec`, dotnet's `-p:`,
      // npm's `--prefix`) can name a configuration, manifest, folder or program that nothing here stamps. A word that is
      // no option is a target, which must be a saved file in the working folder that the tool reads as one: dotnet's
      // project or solution, a file an npm script is given; go's packages stay inside the working folder. cargo reads
      // none: cargo test hands one such word to the test binaries, which libtest matches against test names, so one
      // test name (`TEST_NAME`) may come before "--", and any number after it. After "--" come the test binary's,
      // compiler's or script's own words: cargo test's may be libtest's options and test names, clippy's lint levels,
      // npm's saved files; dotnet's change the test settings, so they ask, as cargo build's and go's "--" do. go's
      // "-args", after which the words reach the test binary, is no listed option, so it asks.
      const words = list.slice(kind === "npm" && !/^t(?:est)?$/.test(list[0]) ? 2 : 1);
      /** dotnet's named project or solution, and go's packages. @type {string[]} */
      const projects = [], packages = [];
      // A saved file with a name no tool reads as a response file or a switch.
      const target = (/** @type {string} */ word) => {
        if (/^[@/\\]/.test(word) || !saved(word)) return false;
        if (kind === "dotnet") projects.push(path.resolve(run, word));
        return true;
      };
      let set = options, names = 0;
      /** A test name cargo test hands on: one before "--", any number after it. @param {string} word */
      const testName = word => list[0] === "test" && word.length <= 256 && TEST_NAME.test(word) && (set === LIBTEST_OPTIONS || ++names === 1);
      for (let at = 0; at < words.length; at++) {
        const word = words[at];
        if (set === options && word === "--") {
          set = kind === "cargo" && list[0] === "clippy" ? LINT_OPTIONS : kind === "cargo" && list[0] === "test" ? LIBTEST_OPTIONS
            : kind === "npm" ? NO_OPTIONS : set;
          if (set !== options) continue;
          listed = false;
          break;
        }
        if (!word.startsWith("-")) {
          if (kind === "go" && !/\.go$/i.test(word)) packages.push(word);
          else if (kind === "cargo" ? !testName(word) : !target(word)) listed = false;
          continue;
        }
        const assigned = /^(-[^=]+)=([^]*)$/.exec(word);
        if (assigned ? set.valued.test(assigned[1]) && plainValue(assigned[2], set, assigned[1]) : set.flags.test(word)) continue;
        if (!assigned && set.attached?.test(word) && plainValue(word.slice(2), set, word.slice(0, 2))) continue;
        if (!assigned && set.valued.test(word) && plainValue(words[at + 1], set, word)) { at++; continue; }
        listed = false;
      }
      // go's packages are read last, and only while the command can still repeat: a large tree takes time to read. Every
      // package's name is checked before any folder is read.
      if (listed) {
        const found = packages.map(goPackage);
        if (found.includes(undefined) || !found.every(one => one && goFolders(one))) listed = false;
      }
      // MSBuild, NuGet and the SDK resolver look for their files from a named project's or solution's folder up.
      for (const file of projects) for (const name of [file, fs.realpathSync.native(file)]) walk(path.dirname(name), /** @type {RegExp} */ (manifests));
      // A named project's Exec runs in its folder, and MSBuild imports from that folder's obj.
      for (const file of projects) for (const name of [file, fs.realpathSync.native(file)]) { scan.programs.push(path.dirname(name)); scan.imports.push(path.dirname(name)); }
    }

    // A script's own arguments, which its saved code reads. Each must be a flag, a plain value, a comma list of plain
    // values or a saved file, and so must a flag's value: a word that names something, a plain one in the run folder,
    // must be inside the working folder once links are followed. A flag is `--name`, perhaps with "=" and a value, or
    // `-x`. A script may read a longer word after one dash as flags run together (`-vx`) or as a letter with its value
    // attached (`-ccfg`, `-n5`): with only letters and digits after a letter, every ending of it is checked as a plain
    // value, and the word itself must name nothing in the run folder. PowerShell's -File reads `-Name` as a parameter's
    // name, whose value is the next word. A path outside, a response file or anything else asks.
    const inside = (/** @type {string} */ word) => {
      const full = path.resolve(run, word);
      try { return under(full, root) && under(nearestReal(full), root); } catch { return false; }
    };
    // A plain name the script may read as a path on its own: inside, and stamped when it is a saved file. It is only a
    // guess at what the script reads, so one with unsaved edits asks instead of stopping the command.
    const plainName = (/** @type {string} */ word) => plainValue(word) && inside(word) && (saved(word, true), true);
    const scriptWord = (/** @type {string} */ word) => (plainValue(word) && inside(word))
      || (word.length <= 256 && LIST.test(word) && inside(word) && word.split(",").every(plainName))
      || (!/^[@/\\]/.test(word) && saved(word));
    const short = (/** @type {string} */ word) => {
      if (!/^-[a-z][a-z0-9]{1,255}$/i.test(word)) return false;
      try { if (fs.lstatSync(path.resolve(run, word), { throwIfNoEntry: false })) return false; } catch { return false; }
      return [...word.slice(1)].every((_, at) => plainName(word.slice(1 + at)));
    };
    const scriptWords = (/** @type {string[]} */ words, /** @type {RegExp} */ flags, together = false) => words.every(word => {
      const flag = flags.exec(word);
      return flag ? flag[1] === undefined || scriptWord(flag[1]) : (together && short(word)) || scriptWord(word);
    });
    let repeatable = false;
    if (POWERSHELL.test(tool)) {
      const at = list.findIndex(a => !/^-(?:NoProfile|NoLogo|NonInteractive)$/i.test(a));
      repeatable = at >= 0 && /^-File$/i.test(list[at]) && hits[at + 1] === true
        && scriptWords(list.slice(at + 2), /^--?[a-z][\w-]*(?:=([^]*))?$/i);
    } else if (RUNNER.test(tool) && kind === tool) repeatable = hits[0] === true && scriptWords(list.slice(1), /^-[a-z]$|^--[a-z][\w-]*(?:=([^]*))?$/i, true);
    else if (VERBS.get(kind)?.test(list[0] ?? "")) repeatable = files.size > 0 && (kind !== "npm" || npmCheck(run, list));
    const patterned = POWERSHELL.test(tool) ? PATTERNED.powershell : SHELL.test(tool) ? PATTERNED.shell : null;
    if (patterned && list.some(patterned)) repeatable = false;
    // A bash or sh word that goes up a ".." after naming a folder leads Git Bash where Solder's name does only when every
    // folder it names before its last ".." is a real one: no link or junction, which Git Bash would follow first, and
    // there, as Git Bash may find by a name what Solder doesn't (a Windows shortcut, a program with ".exe" added). They
    // are looked at whenever the command is planned, the last time just before it starts, so a folder that becomes a
    // junction asks again. A flag's value is checked as the word it is, `--input=../x` going up from the run folder; and
    // the whole word too, as a script may read it as a path: a junction named "--x=sub" beside a real sub would lead
    // `--x=sub/../x` elsewhere. A flag word's first name that isn't there leads nowhere, unless a Windows shortcut of
    // that name could, so `--input=./../x` is still remembered.
    const straight = (/** @type {string} */ word) => {
      const value = /^-[^=]*=/.test(word) ? word.indexOf("=") + 1 : 0;
      return climbsReal(word, value > 0) && (!value || climbsReal(word.slice(value), false));
    };
    const climbsReal = (/** @type {string} */ word, /** @type {boolean} */ flag) => {
      if (!climbs(word)) return true;
      if (ABSOLUTE.test(word) || /^[\\/]|:/.test(word)) return false;
      const parts = word.split(/[\\/]/);
      let at = run;
      try {
        for (const [index, part] of parts.slice(0, parts.lastIndexOf("..")).entries()) {
          if (part === "..") at = path.dirname(at);
          else if (part && part !== ".") {
            at = path.join(at, part);
            const stat = fs.lstatSync(at, { throwIfNoEntry: !(flag && index === 0) });
            if (!stat) return !fs.lstatSync(at + ".lnk", { throwIfNoEntry: false });
            if (stat.isSymbolicLink() || !stat.isDirectory() || path.relative(at, fs.realpathSync.native(at))) return false;
          }
        }
        return true;
      } catch { return false; }
    };
    if (SHELL.test(tool) && !list.every(straight)) repeatable = false;
    repeatable &&= listed;
    // What the approval rests on besides the scans below, as plans compared it before them: the files the command names
    // and the tool settings it reads, and whether the rest of the plan lets it be remembered.
    const baseFiles = [...files], scanned = repeatable;
    // The names a repeat depends on, read only for a command the rest of the plan lets be remembered. A folder or file
    // that can't be read whole leaves the list incomplete: the command asks each time, and still runs once approved
    // (`startsOnce`). Nothing more is read once it is.
    if (repeatable) {
      for (const dir of scan.programs) if (whole) programs(dir);
      if (whole && !fewCandidates(scan.modules)) whole = false;
      for (const dir of scan.modules) if (whole) modules(dir);
      for (const dir of scan.imports) if (whole) imports(dir);
      repeatable = listed && whole;
      if (repeatable && unsaved) return refuse("unsaved");
    }

    const child = childEnv(env, dirs, roots);
    // The copyable display is for manual use in the shown folder. Only the program and argv start the process.
    const command = (win ? "& " + quote(program, true) : quote(program)) + argv.map(a => " " + quote(a)).join("");
    const key = hash(JSON.stringify(["run", binding, program, runtime, root, identity(root), run, identity(run), argv,
      Object.entries(child)]));
    // The names stamped count with the files, under ids no path has.
    for (const [id, kept] of names) files.set("names " + id, JSON.stringify(kept));
    return { program, argv, cwd: run, command, key, stamp: hash(JSON.stringify([key, [...files].sort(), repeatable])),
      repeatable, env: child, scan: { fixed: hash(JSON.stringify([key, baseFiles.sort(), scanned])), whole: !scanned || whole, parts: pieces } };
  } catch { return refuse(); }
}

/** @param {string} text */
function clean(text) {
  return stripVTControlCharacters(text).replace(/\r\n/g, "\n").split("\n").map(line => {
    // A carriage return starts the line again, as progress displays do. Keep what a terminal would show last.
    let end = line.length;
    while (end && line.charCodeAt(end - 1) === 13) end--;
    return line.slice(line.lastIndexOf("\r", end - 1) + 1, end);
  }).join("\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

/**
 * Cleaned text in at most `most` characters: all of it, or its first `head` characters and its end around a marker.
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
 * Truncate before it reaches the transcript. Commands say what failed at the start or the end. A failing one with
 * long output may first say it in the middle, between lines that passed: then that line is kept with a little
 * before it and what follows it, between a shorter start and end. Every cut has its marker and nothing is added.
 * @param {string} text @param {boolean} [failed] The command itself exited with a code other than zero.
 */
function excerptOf(text, failed = false) {
  const plain = ends(text, HEAD, MAX_EXCERPT);
  if (!failed || !plain.clipped) return plain;
  const [specific, general] = SIGNS;
  let at = text.search(specific);
  if (at < 0) {
    at = text.search(general);
    // Keep the longer tail if there is no clue or just a warning well inside the visible start.
    if (at < HEAD - BEFORE) return plain;
  }
  // The end as cut already shows this line and everything after it.
  if (text.length - at <= MAX_EXCERPT - HEAD - GAP.length) return plain;
  // Cut at the start of that line: the two sides meet there, with nothing lost or repeated between them.
  const before = ends(text.slice(0, at), START, START + GAP.length + BEFORE, "trimStart");
  const room = MAX_EXCERPT - 1 - before.excerpt.length;
  const after = ends(text.slice(at), room - GAP.length - END, room, "trimEnd");
  // A line that began again after a carriage return left the earlier side without a line end.
  return { clipped: before.clipped || after.clipped, excerpt: before.excerpt.replace(/[^\n]$/, "$&\n") + after.excerpt };
}

/**
 * Stop the command and what it started: its process group, or on Windows the tree that taskkill finds from it.
 * @param {ReturnType<typeof spawn>} child @param {boolean} gone Its own process has already exited.
 */
function killTree(child, gone) {
  const pid = child.pid;
  const single = () => { try { child.kill("SIGKILL"); } catch { /* Already gone. */ } };
  if (!pid) return;
  if (!win) {
    try { process.kill(-pid, "SIGKILL"); } catch { single(); }
    return;
  }
  // A finished process's number can pass to another program. Only a living one is safe to name.
  if (gone) return;
  try {
    const system = process.env.SystemRoot || "";
    const killer = spawn(path.join(localPath(system) ? system : "C:\\Windows", "System32", "taskkill.exe"),
      ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, shell: false, env: { SystemRoot: system } });
    // Ending the parent first would hide its children from taskkill.
    killer.once("error", single).once("exit", single);
  } catch { single(); }
}

/**
 * One non-interactive child with no input and the plan's environment, never this session's. Output is read to the
 * end, a stop, the time limit (ten minutes at most) or 2 MiB, whichever comes first. A number for code means the
 * command itself exited and issue is empty. Otherwise code is null and issue says why: start, stopped, timeout,
 * limit, capture or interrupted. A stop is never a success. Output is read as UTF-8: bytes that aren't, a legacy
 * tool's say, become replacement marks, and lossy is then true. No other encoding is guessed.
 * @param {NonNullable<ReturnType<typeof commandPlan>>} plan @param {AbortSignal} signal
 * @param {number} [timeoutMs]
 * @returns {Promise<{code:number|null, issue:string, excerpt:string, clipped:boolean, lossy?:true}>}
 */
function executeCommand(plan, signal, timeoutMs = DEADLINE) {
  let lossy = false;
  const report = (/** @type {number|null} */ code, /** @type {string} */ issue, text = "") =>
    ({ code: issue ? null : code, issue, ...excerptOf(text, !issue && !!code), ...(lossy ? { lossy: true } : {}) });
  if (signal.aborted) return Promise.resolve(report(null, "stopped"));
  return new Promise(resolve => {
    /** @type {ReturnType<typeof spawn>} */
    let child;
    try {
      // Its own process group, where there are groups, so a stop reaches what it starts.
      child = spawn(plan.program, plan.argv, {
        cwd: plan.cwd, env: plan.env || {}, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false, detached: !win,
      });
    } catch {
      resolve(report(null, "start"));
      return;
    }
    let reason = "", done = false, gone = false, size = 0;
    /** @type {number|null} */
    let status = null;
    /** @type {NodeJS.Timeout|undefined} */
    let settle;
    /** @type {string[]} */
    const text = [];
    /** Each stream's decoder for the text, and a strict one that only tells whether the bytes were UTF-8. */
    const streams = [child.stdout, child.stderr].map(stream => ({ stream, text: new StringDecoder("utf8"),
      strict: new TextDecoder("utf-8", { fatal: true }), open: true }));
    const strictly = (/** @type {typeof streams[number]} */ s, /** @type {Buffer | undefined} */ buffer = undefined) => {
      if (lossy) return;
      try { buffer ? s.strict.decode(buffer, { stream: true }) : s.strict.decode(); } catch { lossy = true; }
    };
    // A sequence left incomplete at the end of a stream is its last bytes: kept, as a replacement mark. A stop or
    // the size limit cut it, which is said already.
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
      killTree(child, gone);
      // The output closes once the whole tree has gone. Never wait on a survivor that keeps it open.
      clearTimeout(settle);
      settle = setTimeout(finish, gone ? 0 : SETTLE);
    };
    const abort = () => stop("stopped");
    const timer = setTimeout(() => stop("timeout"), timeoutMs > 0 && timeoutMs < DEADLINE ? timeoutMs : DEADLINE);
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
      // No running child to wait for on a failed start. Later errors come from stopping one that has gone.
      if (child.pid) return;
      reason ||= "start";
      finish();
    });
    child.once("exit", code => {
      gone = true;
      status = code;
      // Something the command started may hold the output open. The command's own exit is the result, once what
      // was written has been read: a quiet second, checked after pending output has had its turn, a few times at most.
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
      finish();
    });
  });
}

/**
 * Whether a command the user clicked to approve may still start, once and never remembered, though its plan at the start
 * differs from its card's: when all the approval rests on besides the scans of names and obj is the same (`scan.fixed`),
 * one of the two plans couldn't make those scans whole, a read failing or a folder being too large, and every part both
 * read whole is the same. So a read that fails on only one of them never loses the click, and a program, module or obj
 * import that changed where both could read still stops the start, as a changed file, folder or permission does.
 * @param {any} card @param {any} now @returns {boolean}
 */
function startsOnce(card, now) {
  const a = card?.scan, b = now?.scan;
  if (!a || !b || a.fixed !== b.fixed || (a.whole && b.whole)) return false;
  for (const [id, part] of a.parts) {
    const other = b.parts.get(id);
    if (part !== null && other !== undefined && other !== null && other !== part) return false;
  }
  return true;
}

module.exports = { validCommand, commandPlan, executeCommand, trustedProgram, startsOnce };
