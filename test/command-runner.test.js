// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: wait } = require("node:timers/promises");
const { validCommand, commandPlan, executeCommand } = require("../src/command-runner.js");
const { TestPermissions } = require("../src/test-runner.js");

const win = process.platform === "win32";
const native = path.basename(process.execPath) === (win ? "node.exe" : "node");
// The only program these tests start is this Node.js, on the fixed scripts below. Each ends by itself.
const local = { skip: !native && "Needs a standalone Node.js runtime" };
const exe = (/** @type {string} */ name) => win ? name + ".exe" : name;
const SEARCH = win ? "Path" : "PATH";

const SHOW = 'console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }));';
const LEAF = 'require("node:fs").writeFileSync(process.argv[2], String(process.pid));\nsetTimeout(() => {}, Number(process.argv[3]) || 20000);';
const TREE = 'require("node:child_process").spawn(process.execPath, [require("node:path").join(__dirname, "leaf.cjs"), process.argv[2]],'
  + ' { stdio: "inherit", windowsHide: true });\nsetTimeout(() => {}, 20000);';
const HOLDER = 'require("node:child_process").spawn(process.execPath, [require("node:path").join(__dirname, "leaf.cjs"), process.argv[2], "8000"],'
  + ' { stdio: "inherit", detached: true, windowsHide: true, cwd: require("node:os").tmpdir() }).unref();\nconsole.log("parent done");';
// Prints a saved log from its own folder and ends with the given exit code.
const PRINT = 'process.stdout.write(require("node:fs").readFileSync(process.argv[2]));\nprocess.exitCode = Number(process.argv[3]);';
const GAP = "\n[... output omitted ...]\n";
const LONG = 'process.stdout.write("FIRST LINE\\n");\n'
  + 'for (let i = 0; i < 6000; i++) process.stdout.write("\\u001b[31mfiller " + i + " " + "x".repeat(40) + "\\u001b[0m\\r\\n");\n'
  + 'process.stdout.write("step 1 of 3\\rstep 2 of 3\\rstep 3 of 3\\nLAST LINE\\n");';

/** This session's environment with a chosen search path, and values no child may receive.
 * @param {string[]} dirs @returns {NodeJS.ProcessEnv} */
function envWith(...dirs) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^path$/i.test(name)));
  return { ...env, PATH: dirs.join(path.delimiter), FIXTURE_TOKEN: "do-not-copy", NODE_OPTIONS: "--fixture-must-not-arrive" };
}

/** @param {import("node:test").TestContext} t @param {string} prefix */
function folder(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // Windows lets go of a folder a moment after the last process in it has ended.
  t.after(async () => {
    for (let tries = 0; ; tries++) {
      try { return fs.rmSync(dir, { recursive: true, force: true }); } catch (error) {
        if (tries > 30) throw error;
        await wait(100);
      }
    }
  });
  return dir;
}

/** A file the system could start. Tests only plan these and never start one.
 * @param {string} dir @param {string} name */
function placeholder(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, exe(name));
  fs.writeFileSync(file, win ? "" : "#!/bin/sh\n", { mode: 0o755 });
  return file;
}

/** A working folder with spaces in its name, an empty tools folder first on the search path, then this Node.js.
 * @param {import("node:test").TestContext} t @param {Record<string, string>} [files] */
function fixture(t, files = {}) {
  const root = folder(t, "run command "), tools = folder(t, "run tools ");
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  const context = { cwd: root, binding: "fixture", dirty: (/** @type {string} */ _file) => false,
    env: envWith(tools, path.dirname(process.execPath)) };
  return { root, tools, context };
}

/** A run of lines that passed. @param {number} from @param {number} count */
function passing(from, count) {
  return Array.from({ length: count }, (_, i) => "ok " + (from + i) + " - passing check " + (from + i)).join("\n");
}

/** What long output looked like before failures were looked for, and still does without one. @param {string} log */
function plain(log) {
  return log.slice(0, 2000) + GAP + log.slice(-3974);
}

/** Every part between two markers is one unbroken piece of the real output, in its order and never twice.
 * @param {string} excerpt @param {string} log */
function unbroken(excerpt, log) {
  let from = 0;
  for (const part of excerpt.split(GAP)) {
    const at = log.indexOf(part, from);
    assert.ok(part && at >= from, "Not a piece of the output after " + from + ": " + JSON.stringify(part.slice(0, 80)));
    from = at + part.length;
  }
}

/** Starts this Node.js on the fixture that prints a saved log. @param {import("node:test").TestContext} t */
function printer(t) {
  const { root, context } = fixture(t, { "print.cjs": PRINT });
  let logs = 0;
  return (/** @type {string} */ log, /** @type {number} */ code) => {
    const name = "log " + ++logs + ".txt";
    fs.writeFileSync(path.join(root, name), log);
    const plan = commandPlan(context, { program: "node", args: ["print.cjs", name, String(code)] });
    assert.ok(plan);
    return executeCommand(plan, new AbortController().signal);
  };
}

/** @param {number} pid */
function alive(pid) {
  try { return process.kill(pid, 0); } catch { return false; }
}

/** @param {() => any} check */
async function until(check, ms = 10000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) return false;
    await wait(25);
  }
  return true;
}

test("Only a program, its arguments and a folder below the working folder are accepted", () => {
  for (const args of [{ program: "node", args: [] }, { program: "python3.12", args: ["-m", "pytest", "tests/test_a.py"] },
    { program: "g++", args: ["--version"] }, { program: "./node_modules/.bin/eslint", args: ["."] },
    { program: "tools/build.exe", args: ["--out=dist dir", "Sam's", "", "ünï 日本 😀"], cwd: "packages/web app" },
    { program: ".venv/Scripts/python.exe", args: [], cwd: "." }, { program: "npm", args: ["test"], cwd: "./a/b/" },
    { program: process.execPath, args: ["verify.cjs"], cwd: "" }, { program: process.execPath.replaceAll("\\", "/"), args: [] }]) {
    assert.equal(validCommand(args), true, JSON.stringify(args));
  }
  for (const program of ["", " ", "node ", " node", "a b", "node;calc", "node|x", "-tool", "../tool", "../x/tool", "x/../tool", "./",
    "/", "tools/", "tools//x", "tools\\build.exe", "C:tool.exe", "a:b/tool", "\\\\server\\share\\tool.exe", "nul", "x/con",
    "x/aux.exe", "tool.", "x/tool.", "x/tool ", "x/ tool", "x/a*b", "no\nde", "no\u202ede", "n\u043ede", "x".repeat(65),
    win ? "C:\\tools\\tool.exe:hidden" : "/tools/to|ol", 5, null, undefined, {}, ["node"]]) {
    assert.equal(validCommand({ program, args: [] }), false, String(program));
  }
  for (const args of [undefined, "x", [5], [null], ["a\nb"], ["a\tb"], ["a\u0000b"], ["a\u200bb"], ["a\u00a0b"], ["a\u202eb"],
    ["\ud83d"], Array(65).fill("x"), ["x".repeat(4001)]]) {
    assert.equal(validCommand({ program: "node", args }), false, JSON.stringify(args));
  }
  for (const cwd of ["..", "a/../b", "/abs", "C:/x", "a\\b", "a//b", " a", "a ", "a.", "nul", 5, null, []]) {
    assert.equal(validCommand({ program: "node", args: [], cwd }), false, String(cwd));
  }
  for (const extra of [{ env: {} }, { shell: true }, { timeout: 5 }, { stdin: "" }, { scratch: true }, { files: [] }, { command: "node" }]) {
    assert.equal(validCommand({ program: "node", args: [], ...extra }), false, JSON.stringify(extra));
  }
  for (const args of [null, undefined, [], "node", 5]) assert.equal(validCommand(args), false);
  assert.equal(commandPlan({ cwd: os.tmpdir(), binding: "fixture", dirty: () => false }, { program: "node;calc", args: [] }), null);
});

test("A bare name finds a program only on the trusted search path, never in the project", t => {
  const { root, tools, context } = fixture(t);
  placeholder(root, "tool");
  placeholder(path.join(root, "bin"), "tool");
  const found = placeholder(tools, "tool");
  const args = { program: "tool", args: [] };
  const search = (/** @type {string[]} */ ...dirs) => commandPlan({ ...context, env: envWith(...dirs) }, args);
  const plan = search(root, path.join(root, "bin"), ".", "bin", "", win ? "\\\\server\\share" : "relative/dir", tools, tools + path.sep);
  assert.ok(plan);
  assert.equal(plan.program, found);
  assert.equal(plan.env[SEARCH], tools);
  assert.equal(search(root, path.join(root, "bin")), null);
  assert.equal(search(), null);
  assert.equal(commandPlan(context, { program: "tool-not-here", args: [] }), null);
  // Other project and scratch folders are no place to find programs by name either.
  assert.equal(commandPlan({ ...context, folders: [tools] }, args), null);
  assert.equal(commandPlan({ ...context, folders: ["relative"] }, args), null);
  fs.symlinkSync(path.join(root, "bin"), path.join(tools, "into-project"), "junction");
  assert.equal(search(path.join(tools, "into-project")), null);
  if (win) {
    // The first match decides. A batch file is refused, never skipped for a later program or handed to a shell.
    const first = folder(t, "run batch ");
    fs.writeFileSync(path.join(first, "tool.cmd"), "");
    assert.equal(search(first, tools), null);
    assert.equal(search(tools, first)?.program, found);
  }
});

test("A path below the run folder starts a project binary, and a full path exactly that file", t => {
  const { root, tools, context } = fixture(t);
  const build = placeholder(path.join(root, "tools"), "build");
  const outside = placeholder(tools, "outside");
  const plan = (/** @type {string} */ program, /** @type {string} */ cwd = "") => commandPlan(context, { program, args: [], cwd });
  assert.equal(plan("./tools/build")?.program, build);
  assert.equal(plan("tools/" + exe("build"))?.program, build);
  assert.equal(plan("./build", "tools")?.program, build);
  assert.equal(plan("./build"), null);
  assert.equal(plan("tools/missing"), null);
  // No shell stands behind a file the system can't start itself.
  if (win) {
    for (const name of ["run.cmd", "task.bat", "script.ps1", "plain"]) fs.writeFileSync(path.join(root, "tools", name), "");
    for (const program of ["./tools/run", "./tools/run.cmd", "./tools/task.bat", "./tools/script.ps1", "./tools/plain"]) {
      assert.equal(plan(program), null, program);
    }
  } else {
    fs.writeFileSync(path.join(root, "tools", "plain"), "echo no interpreter line\n", { mode: 0o755 });
    fs.writeFileSync(path.join(root, "tools", "unmarked"), "#!/bin/sh\n", { mode: 0o644 });
    for (const program of ["./tools/plain", "./tools/unmarked"]) assert.equal(plan(program), null, program);
  }
  assert.equal(plan(outside)?.program, outside);
  assert.equal(plan(outside.replaceAll("\\", "/"))?.program, outside);
  assert.equal(plan(build)?.program, build);
  assert.equal(plan(path.join(tools, exe("missing"))), null);
  // A link out of the working folder is not a project binary. Windows may not let this account make one.
  try { fs.symlinkSync(outside, path.join(root, "tools", exe("linked"))); } catch { return; }
  assert.equal(plan("./tools/linked"), null);
});

test("npm starts through the Node.js beside it, without its batch file or a shell", t => {
  const { root, context } = fixture(t, {
    "package.json": JSON.stringify({ scripts: { test: "node --version", "lint:fix": "x", deploy: "x", build: 5 } }),
  });
  const home = folder(t, "run node home ");
  const node = placeholder(home, "node"), bin = path.join(home, "node_modules", "npm", "bin");
  if (win) {
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ["npm", "npx", "yarn"]) fs.writeFileSync(path.join(home, name + ".cmd"), "");
    for (const name of ["npm", "npx"]) fs.writeFileSync(path.join(bin, name + "-cli.js"), "");
  } else fs.writeFileSync(path.join(home, "npm"), "#!/usr/bin/env node\n", { mode: 0o755 });
  const npm = (/** @type {string[]} */ ...args) => commandPlan({ ...context, env: envWith(home) }, { program: "npm", args });
  const plan = npm("test");
  assert.ok(plan);
  if (win) {
    assert.equal(plan.program, node);
    assert.deepEqual(plan.argv, [path.join(bin, "npm-cli.js"), "test"]);
    assert.equal(plan.command, "& '" + node + "' '" + path.join(bin, "npm-cli.js") + "' test");
    assert.deepEqual(commandPlan({ ...context, env: envWith(home) }, { program: "npx", args: ["tool"] })?.argv, [path.join(bin, "npx-cli.js"), "tool"]);
    assert.equal(commandPlan({ ...context, env: envWith(home) }, { program: "yarn", args: ["test"] }), null);
  } else {
    assert.equal(plan.program, path.join(home, "npm"));
    assert.deepEqual(plan.argv, ["test"]);
  }
  // Only a script the manifest defines, with a name that says it checks, may repeat.
  for (const args of [["test"], ["t"], ["run", "lint:fix"], ["run-script", "test"]]) {
    assert.equal(npm(...args)?.repeatable, true, args.join(" "));
  }
  // A word after "--" reaches the script, which nothing here checks, unless it is a saved file.
  for (const args of [["run", "deploy"], ["run", "missing"], ["run", "build"], ["run"], ["install"], ["--silent", "test"], [],
    ["test", "--", "--watch=false"]]) {
    assert.equal(npm(...args)?.repeatable, false, args.join(" "));
  }
  const unsaved = commandPlan({ ...context, env: envWith(home), dirty: file => path.basename(file) === "package.json" }, { program: "npm", args: ["test"] });
  assert.equal(unsaved, null);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node --help" } }));
  const changed = npm("test");
  assert.ok(changed);
  assert.equal(changed.key, plan.key);
  assert.notEqual(changed.stamp, plan.stamp);
  if (win) {
    // An npm installed apart from Node.js has none beside it and uses the one on the search path.
    const apart = folder(t, "run npm apart ");
    const entry = path.join(apart, "node_modules", "npm", "bin", "npm-cli.js");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    for (const file of [entry, path.join(apart, "npm.cmd")]) fs.writeFileSync(file, "");
    const moved = commandPlan({ ...context, env: envWith(apart, home) }, { program: "npm", args: ["test"] });
    assert.deepEqual([moved?.program, moved?.argv[0]], [node, entry]);
    assert.equal(commandPlan({ ...context, env: envWith(apart) }, { program: "npm", args: ["test"] }), null);
    fs.rmSync(path.join(bin, "npm-cli.js"));
    assert.equal(npm("test"), null);
  }
});

test("The copyable display quotes every word a shell would read differently", t => {
  const { context } = fixture(t);
  const home = path.join(folder(t, "run quoting "), "Sam's tools");
  const tool = placeholder(home, "tool");
  const words = ["-e", "x", "two words", "it's", "", "-Dfoo.bar=1", "--flag=a.b", "plain.txt", "$HOME", "a;b", "--", "./x", "7", "~", "%PATH%"];
  const plan = commandPlan({ ...context, env: envWith(home) }, { program: "tool", args: words });
  assert.ok(plan);
  assert.equal(plan.program, tool);
  assert.deepEqual(plan.argv, words);
  assert.equal(plan.command, win
    ? "& '" + tool.replace("'", "''") + "' -e x 'two words' 'it''s' '' '-Dfoo.bar=1' --flag=a.b plain.txt '$HOME' 'a;b' -- ./x '7' '~' '%PATH%'"
    : "'" + tool.replace("'", "'\\''") + "' -e x 'two words' 'it'\\''s' '' '-Dfoo.bar=1' --flag=a.b plain.txt '$HOME' 'a;b' -- ./x '7' '~' '%PATH%'");
});

test("The run folder is a real folder below the working folder", t => {
  const { root, tools, context } = fixture(t, { "pkg/web app/Sam's [draft]/keep": "", "file.txt": "" });
  placeholder(tools, "tool");
  const command = { program: "tool", args: [] };
  const at = (/** @type {string} */ cwd) => commandPlan(context, { ...command, cwd });
  const deep = path.join(root, "pkg", "web app", "Sam's [draft]");
  const top = commandPlan(context, command);
  assert.ok(top);
  assert.equal(top.cwd, root);
  for (const cwd of ["", ".", "./"]) assert.equal(at(cwd)?.key, top.key);
  assert.equal(at("pkg/web app/Sam's [draft]")?.cwd, deep);
  assert.equal(at("./pkg/web app/Sam's [draft]/")?.cwd, deep);
  assert.notEqual(at("pkg")?.key, top.key);
  // The folder is shown beside the command, never inside it.
  assert.equal(at("pkg/web app")?.command, top.command);
  assert.equal(at("missing"), null);
  assert.equal(at("file.txt"), null);
  fs.symlinkSync(deep, path.join(root, "linked"), "junction");
  assert.equal(at("linked"), null);
  for (const cwd of [path.parse(root).root, "relative", path.join(root, "missing"), root + path.sep, path.join(root, "linked")]) {
    assert.equal(commandPlan({ ...context, cwd }, command), null, cwd);
  }
  assert.equal(commandPlan({ ...context, binding: "" }, command), null);
});

test("The child's environment is a short fixed list with a trusted search path", t => {
  const { root, tools, context } = fixture(t);
  placeholder(tools, "tool");
  const env = { ...envWith(tools, root), JAVA_HOME: path.join(root, "jdk"), GOPATH: tools, ComSpec: path.join(root, "cmd.exe"),
    npm_config_token: "x", GITHUB_TOKEN: "x", PYTHONPATH: root, PYTHONSTARTUP: path.join(root, "start.py") };
  const plan = commandPlan({ ...context, env }, { program: "tool", args: [] });
  assert.ok(plan);
  // Python would otherwise reuse a cached import after a fix saved within the same second.
  assert.equal(plan.env.PYTHONDONTWRITEBYTECODE, "1");
  assert.equal(plan.env.NO_COLOR, "1");
  assert.equal(plan.env[SEARCH], tools);
  assert.equal(plan.env.GOPATH, tools);
  const names = Object.keys(plan.env).map(name => name.toUpperCase());
  for (const name of ["FIXTURE_TOKEN", "NODE_OPTIONS", "JAVA_HOME", "NPM_CONFIG_TOKEN", "GITHUB_TOKEN", "PYTHONPATH", "PYTHONSTARTUP"]) {
    assert.equal(names.includes(name), false, name);
  }
  assert.ok(names.length < 40);
  if (win) {
    assert.equal(plan.env.ComSpec, path.join(String(process.env.SystemRoot), "System32", "cmd.exe"));
    assert.equal(plan.env.PATHEXT, ".COM;.EXE;.BAT;.CMD");
  }
  // A different environment is a different command.
  assert.notEqual(commandPlan({ ...context, env: { ...env, GOPATH: path.dirname(tools) } }, { program: "tool", args: [] })?.key, plan.key);
});

test("Only a recognised check with a fixed program, script and manifests may repeat", t => {
  const { root, tools, context } = fixture(t, {
    "verify.cjs": 'require("./lib/price.cjs");', "lib/price.cjs": "module.exports = 1;", "package.json": "{}",
    "sub/package.json": "{}", "sub/check.cjs": "", "build.ps1": "", "tests/test_a.py": "", "app/App.sln": "",
    "rust/Cargo.toml": "", "gomod/go.mod": "", "bare/keep": "",
  });
  // Placeholders stand in for every program here, Node.js included. Nothing is started.
  for (const name of ["tool", "pwsh", "cargo", "go", "dotnet", "python", "pytest", "sudo", "cmd"]) placeholder(tools, name);
  const node = placeholder(tools, "node");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  for (const [program, args, cwd] of /** @type {[string, string[], string?][]} */ ([
    ["node", ["verify.cjs"]], [node, ["verify.cjs"]], ["node", ["./sub/check.cjs", "--fast"]], ["node", ["check.cjs"], "sub"],
    ["pwsh", ["-NoProfile", "-File", "build.ps1", "-Fast"]], ["pwsh", ["-file", "./build.ps1"]], ["python", ["tests/test_a.py"]],
    ["python", ["-m", "pytest", "tests/test_a.py"]], ["pytest", ["tests/test_a.py"]], ["cargo", ["test"], "rust"],
    ["go", ["test", "./..."], "gomod"], ["dotnet", ["test"], "app"],
  ])) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + args.join(" "));
  for (const [program, args, cwd] of /** @type {[string, string[], string?][]} */ ([
    ["node", ["-e", "1"]], ["node", ["--require", "./lib/price.cjs", "verify.cjs"]], ["node", ["missing.cjs"]], ["node", []],
    ["tool", ["verify.cjs"]], ["pwsh", ["-Command", "build.ps1"]], ["pwsh", ["build.ps1"]], ["pwsh", ["-File"]],
    ["python", ["-m", "pytest"], "bare"], ["python", ["-m", "http.server"]], ["cargo", ["run"], "rust"], ["cargo", ["test"], "bare"],
    ["go", ["run", "."], "gomod"], ["dotnet", ["run"], "app"],
  ])) assert.equal(plan(program, args, cwd)?.repeatable, false, program + " " + args.join(" "));
  assert.equal(plan("sudo", ["node", "verify.cjs"]), null);
  assert.equal(plan("cmd", ["/c", "verify.cjs"]), null);

  const first = plan("node", ["verify.cjs"]);
  assert.ok(first);
  const grants = new TestPermissions();
  grants.remember("chat", first);
  // Code the script imports may change between a failing run and its repeat.
  fs.writeFileSync(path.join(root, "lib", "price.cjs"), "module.exports = 2;");
  const again = plan("node", ["verify.cjs"]);
  assert.ok(again);
  assert.equal(again.stamp, first.stamp);
  assert.equal(grants.allows("chat", again), true);
  assert.equal(grants.allows("other chat", again), false);
  for (const other of [plan("node", ["verify.cjs", "--fast"]), plan("node", ["check.cjs"], "sub"), plan(node, ["./verify.cjs"]),
    commandPlan({ ...context, binding: "another recipient" }, { program: "node", args: ["verify.cjs"] }),
    commandPlan({ ...context, env: envWith(tools, root, path.dirname(tools)) }, { program: "node", args: ["verify.cjs"] })]) {
    assert.ok(other);
    assert.notEqual(other.key, first.key);
    assert.equal(grants.allows("chat", other), false);
  }
  // The script itself, and the manifest that decides how it loads, need a new approval when they change.
  fs.appendFileSync(path.join(root, "verify.cjs"), "\n// Edit");
  const edited = plan("node", ["verify.cjs"]);
  assert.ok(edited);
  assert.equal(edited.key, first.key);
  assert.notEqual(edited.stamp, first.stamp);
  assert.equal(grants.allows("chat", edited), false);
  assert.equal(grants.count("chat"), 0);
  fs.writeFileSync(path.join(root, "package.json"), '{ "type": "commonjs" }');
  const manifest = plan("node", ["verify.cjs"]);
  assert.ok(manifest);
  assert.equal(manifest.key, first.key);
  assert.notEqual(manifest.stamp, edited.stamp);
  const nearer = plan("node", ["check.cjs"], "sub");
  fs.rmSync(path.join(root, "sub", "package.json"));
  assert.notEqual(plan("node", ["check.cjs"], "sub")?.stamp, nearer?.stamp);
  // The process reads what is on disk, so a named file with unsaved edits stops the run.
  const unsaved = (/** @type {string} */ name, args = ["verify.cjs"], program = "node") =>
    commandPlan({ ...context, dirty: file => !path.relative(file, path.join(root, name)) }, { program, args });
  assert.equal(unsaved("verify.cjs"), null);
  assert.equal(unsaved("package.json"), null);
  assert.equal(unsaved("lib/price.cjs", ["--config=lib/price.cjs"], "tool"), null);
  assert.ok(unsaved("lib/price.cjs"));
  assert.ok(unsaved("verify.cjs", ["--version"]));
});

test("The command receives exactly its arguments, its folder and the small environment", local, async t => {
  const { tools, context } = fixture(t, { "show.cjs": SHOW, "pkg dir/Sam's [draft]/keep": "" });
  const words = ["two words", 'say "hi"', "back\\slash\\", "sp ace\\", "%PATH%", "a&b", "^caret", "$x", "", "it's", "*.cjs", "ünï 日本"];
  const plan = commandPlan(context, { program: "node", args: ["../../show.cjs", ...words], cwd: "pkg dir/Sam's [draft]" });
  assert.ok(plan);
  assert.equal(plan.program, path.join(path.dirname(process.execPath), exe("node")));
  const result = await executeCommand(plan, new AbortController().signal);
  assert.deepEqual([result.code, result.issue, result.clipped], [0, "", false], result.excerpt);
  const seen = JSON.parse(result.excerpt);
  assert.deepEqual(seen.argv, words);
  assert.equal(fs.realpathSync.native(seen.cwd), plan.cwd);
  assert.equal(seen.env.PYTHONDONTWRITEBYTECODE, "1");
  // The child searches the trusted folders only, not this session's own search path.
  assert.equal(seen.env[SEARCH], plan.env[SEARCH]);
  assert.equal(plan.env[SEARCH], [tools, path.dirname(process.execPath)].join(path.delimiter));
  const names = Object.keys(seen.env).map(name => name.toUpperCase());
  assert.equal(names.filter(name => name === "PATH").length, 1);
  for (const name of ["FIXTURE_TOKEN", "NODE_OPTIONS"]) assert.equal(names.includes(name), false, name);
});

test("A failing command keeps its exit code, and long output keeps its start and end", local, async t => {
  const { context } = fixture(t, {
    "fail.cjs": 'console.log("checked 3 files"); console.error("2 problems"); process.exitCode = 3;',
    "long.cjs": LONG, "medium.cjs": 'console.log("HEAD " + "m".repeat(9000) + " TAIL");',
  });
  const run = (/** @type {string} */ script) => {
    const plan = commandPlan(context, { program: "node", args: [script] });
    assert.ok(plan);
    return executeCommand(plan, new AbortController().signal);
  };
  const failed = await run("fail.cjs");
  assert.deepEqual([failed.code, failed.issue, failed.clipped], [3, "", false]);
  assert.match(failed.excerpt, /checked 3 files/);
  assert.match(failed.excerpt, /2 problems/);
  const long = await run("long.cjs");
  assert.deepEqual([long.code, long.issue, long.clipped], [0, "", true]);
  assert.ok(long.excerpt.length <= 6000);
  assert.match(long.excerpt, /^FIRST LINE\nfiller 0 x+\nfiller 1 /);
  assert.match(long.excerpt, /\n\[\.\.\. output omitted \.\.\.\]\n/);
  assert.match(long.excerpt, /filler 5999 x+\nstep 3 of 3\nLAST LINE$/);
  assert.doesNotMatch(long.excerpt, /[\u001b\r]|step 1 of 3/);
  const medium = await run("medium.cjs");
  assert.equal(medium.clipped, true);
  assert.equal(medium.excerpt.length, 6000);
  assert.match(medium.excerpt, /^HEAD m+\n\[\.\.\. output omitted \.\.\.\]\nm+ TAIL$/);
});

test("A failing command's long output keeps the first failed check from between the lines that passed", local, async t => {
  const run = printer(t);
  const failure = "not ok 5001 - totals add up\n  ---\n  error: 'Expected 4, got 5'\n  ...";
  const log = ["TAP version 13", passing(1, 5000), failure, passing(5002, 5000), "# pass 10000", "# fail 1"].join("\n");
  const failed = await run(log, 1);
  assert.deepEqual([failed.code, failed.issue, failed.clipped], [1, "", true]);
  assert.ok(failed.excerpt.length <= 6000);
  assert.ok(failed.excerpt.startsWith("TAP version 13\nok 1 - passing check 1\n"));
  assert.ok(failed.excerpt.includes("ok 5000 - passing check 5000\n" + failure + "\nok 5002 - passing check 5002\n"));
  assert.ok(failed.excerpt.endsWith("ok 10001 - passing check 10001\n# pass 10000\n# fail 1"));
  // The start, the failed check with its neighbours and the end, with a marker at each of the two cuts.
  assert.equal(failed.excerpt.split(GAP).length, 3);
  unbroken(failed.excerpt, log);
  // The exit code decides. The same output from a command that passed is cut as it always was.
  assert.deepEqual(await run(log, 0), { code: 0, issue: "", excerpt: plain(log), clipped: true });

  // A measured case: one failed test and its assertion between thousands of lines that passed, then a plain ending.
  const tests = (/** @type {number} */ from, /** @type {number} */ count) =>
    Array.from({ length: count }, (_, i) => "PASSED test_case_" + (from + i)).join("\n");
  const measured = [tests(1, 3100), "FAILED test_round_tax", "AssertionError actual 21 expected 15", tests(3101, 3600),
    "Finished in 2.4 seconds"].join("\n");
  const hidden = await run(measured, 1);
  assert.deepEqual([hidden.code, hidden.issue, hidden.clipped], [1, "", true]);
  assert.ok(hidden.excerpt.length <= 6000);
  assert.ok(hidden.excerpt.includes("PASSED test_case_3100\nFAILED test_round_tax\nAssertionError actual 21 expected 15\nPASSED test_case_3101\n"));
  assert.ok(hidden.excerpt.startsWith("PASSED test_case_1\n") && hidden.excerpt.endsWith("PASSED test_case_6700\nFinished in 2.4 seconds"));
  assert.equal(hidden.excerpt.split(GAP).length, 3);
  unbroken(hidden.excerpt, measured);

  // An error line that a check which passed may print gives way to a later line only a test runner writes.
  const logged = [passing(1, 2000), "Error: refused a negative total, as it should", passing(2001, 3000), failure, passing(5002, 5000)].join("\n");
  const ranked = await run(logged, 1);
  assert.ok(ranked.excerpt.includes("ok 5000 - passing check 5000\n" + failure + "\nok 5002 - "));
  assert.doesNotMatch(ranked.excerpt, /refused a negative total/);
  unbroken(ranked.excerpt, logged);

  // A failure the end already shows is left as it was, and one in the first line needs only the one cut.
  const late = [passing(1, 6000), failure, "# fail 1"].join("\n");
  assert.deepEqual(await run(late, 1), { code: 1, issue: "", excerpt: plain(late), clipped: true });
  const early = [failure, passing(2, 6000)].join("\n");
  const first = await run(early, 1);
  assert.ok(first.excerpt.length <= 6000);
  assert.ok(first.excerpt.startsWith(failure + "\nok 2 - ") && first.excerpt.endsWith("ok 6001 - passing check 6001"));
  assert.equal(first.excerpt.split(GAP).length, 2);
  unbroken(first.excerpt, early);
});

test("Long failing output with no recognised failure line keeps its start and end as before", local, async t => {
  const run = printer(t);
  const quiet = ["TAP version 13", passing(1, 9000), "# pass 9000"].join("\n");
  assert.deepEqual(await run(quiet, 2), { code: 2, issue: "", excerpt: plain(quiet), clipped: true });
  // A generic warning already visible at the start should not displace a useful detail near the end.
  const warning = ["Failed to read optional cache, using defaults", passing(1, 6000),
    "Totals mismatch: 21 vs 15", passing(6001, 100)].join("\n");
  const result = await run(warning, 1);
  assert.ok(result.excerpt.includes("Totals mismatch: 21 vs 15"));
  assert.equal(result.excerpt, plain(warning));
  // Lines that passed or were set aside, whatever they mention, and words that only contain a failure word.
  const mentions = ["ok 4001 - reports Error: when the file is missing", "\u2714 prints FAILED for a wrong total",
    "PASS src/error.test.js", "# Subtest: throws TypeError: bad input", "not ok 4002 - rounding # TODO not written yet",
    "    ok 1 - nested AssertionError is caught", "checked error-handling.js, 0 errors", "FAIL_FAST=1 MAX_ERRORS=5"];
  const log = [passing(1, 4000), ...mentions, passing(4003, 4000), "exit status 1"].join("\n");
  assert.deepEqual(await run(log, 1), { code: 1, issue: "", excerpt: plain(log), clipped: true });
});

test("Failure lines of common tools are found, with colour, indentation, other line ends and wide characters", local, async t => {
  const run = printer(t);
  const signs = [
    'Traceback (most recent call last):\n  File "verify.py", line 3, in <module>\nAssertionError: totals differ',
    "AssertionError [ERR_ASSERTION]: totals differ",
    "AssertionError actual 21 expected 15",
    "java.lang.IllegalStateException: totals differ",
    "Error: refused a negative total",
    "src/price.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "price.c:7:12: error: expected ';' before 'return'",
    "error[E0308]: mismatched types",
    "tests/test_price.py::test_total FAILED",
    "--- FAIL: TestTotal (0.00s)",
    "    not ok 2 - nested totals",
    "thread 'main' panicked at src/main.rs:2:5:",
    "  12:5  error  'total' is assigned a value but never used",
    "npm error code ELIFECYCLE",
  ];
  const around = (/** @type {string} */ sign) => [passing(1, 400), sign, passing(401, 400)].join("\n");
  const results = await Promise.all(signs.map(sign => run(around(sign), 1)));
  for (const [i, sign] of signs.entries()) {
    const { code, excerpt } = results[i];
    assert.equal(code, 1);
    assert.ok(excerpt.length <= 6000, sign);
    assert.ok(excerpt.includes("ok 400 - passing check 400\n" + sign + "\nok 401 - passing check 401\n"), sign);
    assert.equal(excerpt.split(GAP).length, 3, sign);
    unbroken(excerpt, around(sign));
  }

  // Colour codes and Windows line ends are cleaned as before, and a line drawn again shows what a terminal would.
  const coloured = around("\u001b[31m\u2716 totals add up (1.2ms)\u001b[39m\nrunning 1 of 2\rrunning 2 of 2").replace(/\n/g, "\r\n");
  const shown = await run(coloured, 1);
  assert.ok(shown.excerpt.includes("ok 400 - passing check 400\n\u2716 totals add up (1.2ms)\nrunning 2 of 2\nok 401 - "));
  assert.doesNotMatch(shown.excerpt, /[\u001b\r]|running 1 of 2/);
  unbroken(shown.excerpt, around("\u2716 totals add up (1.2ms)\nrunning 2 of 2"));
  // A failure written over a progress line starts where it was written. What it replaced stays as a line of its own.
  const drawn = await run(around("checking totals\rFAILED totals"), 1);
  assert.ok(drawn.excerpt.includes("ok 400 - passing check 400\nchecking totals\nFAILED totals\nok 401 - "));
  unbroken(drawn.excerpt, around("checking totals\nFAILED totals"));

  // Cuts never split a character in two, whichever half of a pair they land on, and unseen characters are removed.
  for (const name of ["a", "ab"]) {
    const smiles = "\ud83d\ude00".repeat(4000);
    const log = [passing(1, 400), "not ok 401 - " + name + " \u0007\u202etotals \u65e5\u672c", smiles, passing(402, 400), smiles,
      "end " + name].join("\n");
    const { excerpt } = await run(log, 1);
    assert.ok(excerpt.length <= 6000);
    assert.ok(excerpt.includes("ok 400 - passing check 400\nnot ok 401 - " + name + " totals \u65e5\u672c\n\ud83d\ude00"));
    assert.ok(excerpt.endsWith("\ud83d\ude00\nend " + name));
    assert.doesNotMatch(excerpt.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""), /[\ud800-\udfff\u0007\u202e]/);
    unbroken(excerpt, log.replace(/[\u0007\u202e]/g, ""));
  }
});

test("Stop, the time limit and excess output end the whole process tree and never read as success", local, async t => {
  const { root, context } = fixture(t, {
    "tree.cjs": TREE, "leaf.cjs": LEAF, "wait.cjs": "setTimeout(() => {}, 20000);",
    "flood.cjs": 'process.stdout.write("x".repeat(3 * 1024 * 1024));\nsetTimeout(() => {}, 20000);',
  });
  const plan = (/** @type {string[]} */ ...args) => {
    const made = commandPlan(context, { program: "node", args });
    assert.ok(made);
    return made;
  };
  const mark = path.join(root, "leaf.pid"), controller = new AbortController();
  const pending = executeCommand(plan("tree.cjs", mark), controller.signal);
  assert.ok(await until(() => fs.existsSync(mark) && fs.readFileSync(mark, "utf8")));
  const leaf = Number(fs.readFileSync(mark, "utf8"));
  assert.equal(alive(leaf), true);
  controller.abort();
  const stopped = await pending;
  assert.deepEqual([stopped.code, stopped.issue], [null, "stopped"]);
  assert.ok(await until(() => !alive(leaf)), "The stop reaches what the command started");
  assert.deepEqual(await executeCommand(plan("wait.cjs"), controller.signal), { code: null, issue: "stopped", excerpt: "", clipped: false });
  const late = await executeCommand(plan("wait.cjs"), new AbortController().signal, 200);
  assert.deepEqual([late.code, late.issue], [null, "timeout"]);
  const noisy = await executeCommand(plan("flood.cjs"), new AbortController().signal);
  assert.deepEqual([noisy.code, noisy.issue, noisy.clipped], [null, "limit", true]);
  assert.ok(noisy.excerpt.length <= 6000);
  const missing = { ...plan("wait.cjs"), program: path.join(root, "missing", exe("node")) };
  assert.deepEqual(await executeCommand(missing, new AbortController().signal), { code: null, issue: "start", excerpt: "", clipped: false });
});

test("A command that leaves something holding its output still ends with its own exit code", local, async t => {
  const { root, context } = fixture(t, { "holder.cjs": HOLDER, "leaf.cjs": LEAF });
  const mark = path.join(root, "leaf.pid");
  const plan = commandPlan(context, { program: "node", args: ["holder.cjs", mark] });
  assert.ok(plan);
  const began = Date.now();
  const result = await executeCommand(plan, new AbortController().signal);
  const took = Date.now() - began;
  // The fixture's leftover process ends by itself after eight seconds. End it sooner so the folder can be removed.
  assert.ok(await until(() => fs.existsSync(mark) && fs.readFileSync(mark, "utf8")));
  const leaf = Number(fs.readFileSync(mark, "utf8"));
  try { process.kill(leaf); } catch { /* Already gone. */ }
  await until(() => !alive(leaf));
  assert.deepEqual([result.code, result.issue, result.excerpt], [0, "", "parent done"]);
  assert.ok(took < 6000, "Waited " + took + " ms");
});

test("A command ended from outside is interrupted, not finished", { skip: (win || !native) && "Signals end processes on POSIX only" }, async t => {
  const { context } = fixture(t, { "ended.cjs": 'console.log("partial"); process.kill(process.pid, "SIGKILL"); setTimeout(() => {}, 20000);' });
  const plan = commandPlan(context, { program: "node", args: ["ended.cjs"] });
  assert.ok(plan);
  const result = await executeCommand(plan, new AbortController().signal);
  assert.deepEqual([result.code, result.issue], [null, "interrupted"]);
});

test("A refusal gives its reason once in one word, and a plan gives none", t => {
  const { root, tools, context } = fixture(t, {
    "verify.cjs": "", "package.json": "{}", "file.txt": "", "tools/script.ps1": "", "sub/keep": "",
  });
  // Placeholders again, Node.js included. Nothing is started.
  for (const name of ["tool", "node", "cmd", "sudo"]) placeholder(tools, name);
  placeholder(path.join(root, "bin"), "planted");
  fs.symlinkSync(path.join(root, "sub"), path.join(root, "linked"), "junction");
  const run = (/** @type {any} */ program, /** @type {any} */ args = [], /** @type {any} */ cwd = "") => ({ program, args, cwd });
  const reason = (/** @type {any} */ args, changes = {}) => {
    /** @type {string[]} */
    const codes = [];
    assert.equal(commandPlan({ ...context, ...changes }, args, code => codes.push(code)), null, JSON.stringify(args));
    assert.equal(codes.length, 1, JSON.stringify(args));
    return codes[0];
  };
  const unsaved = (/** @type {string} */ name) => ({ dirty: (/** @type {string} */ file) => path.basename(file) === name });

  for (const args of [run("tool-not-here"), run("tools/missing"), run("./tools/script.ps1"), run("node;calc"),
    run(path.join(tools, exe("missing")))]) assert.equal(reason(args), "program", JSON.stringify(args));
  // A program planted in the project is not found by name, so it counts as missing.
  assert.equal(reason(run("planted"), { env: envWith(path.join(root, "bin")) }), "program");

  for (const cwd of ["missing", "file.txt", "linked", "../outside", "sub/missing"]) assert.equal(reason(run("tool", [], cwd)), "folder", cwd);
  for (const cwd of ["relative", path.parse(root).root, path.join(root, "missing"), path.join(root, "linked")]) {
    assert.equal(reason(run("tool"), { cwd }), "folder", cwd);
  }

  assert.equal(reason(run("node", ["verify.cjs"]), unsaved("verify.cjs")), "unsaved");
  assert.equal(reason(run("node", ["verify.cjs"]), unsaved("package.json")), "unsaved");
  assert.equal(reason(run("tool", ["--config=verify.cjs"]), unsaved("verify.cjs")), "unsaved");

  // Refused by name, whether or not such a program is there, and before the folder is looked at.
  for (const args of [run("cmd", ["/c", "dir"]), run("sudo", ["node", "verify.cjs"]), run(path.join(tools, exe("cmd"))),
    run("cmd", [], "missing")]) assert.equal(reason(args), "unsupported", JSON.stringify(args));
  assert.equal(reason(run("runas"), { env: envWith() }), "unsupported");

  for (const args of [null, "tool", { program: "tool", args: [], env: {} }, run("tool", ["a\nb"]), run("tool", "x")]) {
    assert.equal(reason(args), "other", JSON.stringify(args));
  }
  assert.equal(reason(run("tool"), { binding: "" }), "other");
  assert.equal(reason(run("tool"), { folders: ["relative"] }), "other");

  if (win) {
    const home = folder(t, "run launchers ");
    for (const name of ["yarn.cmd", "npm.cmd", "npx.cmd"]) fs.writeFileSync(path.join(home, name), "");
    const bin = path.join(root, "node_modules", ".bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ["eslint", "eslint.cmd", "eslint.ps1"]) fs.writeFileSync(path.join(bin, name), "");
    fs.writeFileSync(path.join(root, "tools", "run.bat"), "");
    // Named outright, with or without the file, a usable folder or forward slashes.
    for (const args of [run("build.cmd"), run("./tools/run.bat"), run(path.join(root, "tools", "run.bat")), run("tools\\build.CMD"),
      run("build.cmd", [], "missing")]) assert.equal(reason(args), "batch", JSON.stringify(args));
    // Reached the way a terminal would: an npm package's launcher, and one found first on the search path.
    assert.equal(reason(run("./node_modules/.bin/eslint", ["."])), "batch");
    assert.equal(reason(run("yarn", ["test"]), { env: envWith(home, tools) }), "batch");
    // npm's launcher without npm's own entry script, and without any Node.js to start it.
    assert.equal(reason(run("npm", ["test"]), { env: envWith(home, tools) }), "batch");
    fs.mkdirSync(path.join(home, "node_modules", "npm", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, "node_modules", "npm", "bin", "npx-cli.js"), "");
    assert.equal(reason(run("npx", ["tool"]), { env: envWith(home) }), "batch");
  } else assert.equal(reason(run("build.cmd")), "program");

  /** @type {string[]} */
  const said = [];
  for (const args of [run("node", ["verify.cjs"]), run("tool", ["--flag"], "sub"), run("./bin/planted"), run(path.join(tools, exe("tool")))]) {
    assert.ok(commandPlan(context, args, code => said.push(code)), JSON.stringify(args));
  }
  assert.deepEqual(said, []);
  // The reason stays optional, and a reporter that fails changes nothing.
  assert.equal(commandPlan(context, run("tool-not-here")), null);
  assert.equal(commandPlan(context, run("tool-not-here"), /** @type {any} */ ("not a function")), null);
  assert.equal(commandPlan(context, run("tool-not-here"), () => { throw new Error("reporter"); }), null);
});

test("Run stamps include Cargo configuration and build scripts from the run folder through the root", t => {
  const { root, tools, context } = fixture(t, { "crate/Cargo.toml": "" });
  placeholder(tools, "cargo");
  const plan = () => commandPlan(context, { program: "cargo", args: ["test"], cwd: "crate" });
  // rustup picks the toolchain, which may be any folder's, by the toolchain file nearest the run folder.
  for (const name of [".cargo/config.toml", "crate/.cargo/config", "build.rs", "crate/build.rs", "rust-toolchain.toml", "crate/rust-toolchain"]) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const value of ["first", "other"]) {
      const before = plan();
      assert.ok(before?.repeatable);
      fs.writeFileSync(file, value);
      assert.notEqual(plan()?.stamp, before.stamp, name);
    }
  }
});

test("Run stamps include the package files dotnet restores by, from the run folder through the root, in each spelling", t => {
  const { root, tools, context } = fixture(t, { "app/src/App.csproj": "" });
  placeholder(tools, "dotnet");
  const plan = () => commandPlan(context, { program: "dotnet", args: ["test"], cwd: "app/src" });
  // A project with none of them repeats as before.
  assert.equal(plan()?.repeatable, true);
  // Central package versions and NuGet's sources decide which packages restore, and so what code a build or test runs.
  // NuGet reads nuget.config, NuGet.config and NuGet.Config; one folder can hold only one of them on Windows.
  // MSBuild reads Directory.Build.rsp's words as more of its command line.
  for (const name of ["Directory.Packages.props", "app/src/Directory.Packages.props", "nuget.config", "app/NuGet.config",
    "app/src/NuGet.Config", "Directory.Build.props", "app/src/Directory.Build.targets", "Directory.Build.rsp", "app/src/Directory.Build.rsp"]) {
    const file = path.join(root, name);
    for (const value of ["<Project />", "<Project>\n</Project>"]) {
      const before = plan();
      assert.equal(before?.repeatable, true, name);
      fs.writeFileSync(file, value);
      assert.notEqual(plan()?.stamp, before.stamp, name);
    }
  }
  assert.equal(plan()?.repeatable, true);
});

test("Run stamps the files dotnet reads from a named project's or solution's folder up, not only from the run folder", t => {
  const { root, tools, context } = fixture(t, { "sub/sub.csproj": "", "a/b/c/C.csproj": "", "sln/App.sln": "", "sln/App.slnx": "" });
  placeholder(tools, "dotnet");
  const plan = (/** @type {string[]} */ args) => commandPlan(context, { program: "dotnet", args });
  // MSBuild, NuGet and the SDK resolver look from the named project's folder up to the drive's root.
  for (const [args, names] of /** @type {[string[], string[]][]} */ ([
    [["build", "sub/sub.csproj"], ["sub/Directory.Build.props", "sub/Directory.Build.targets", "sub/Directory.Packages.props",
      "sub/NuGet.Config", "sub/global.json"]],
    [["test", "a/b/c/C.csproj", "--no-restore"], ["a/b/c/Directory.Build.props", "a/Directory.Packages.props", "a/b/nuget.config"]],
    // A solution's build also imports Directory.Solution.props and .targets from its folder up, and the files named
    // for it beside it.
    [["test", "sln/App.sln"], ["sln/Directory.Build.props", "sln/Directory.Build.targets", "sln/Directory.Solution.props",
      "Directory.Solution.targets", "sln/before.App.sln.targets", "sln/after.App.sln.targets", "sln/Directory.Build.rsp"]],
    [["test", "sln/App.slnx"], ["sln/before.App.slnx.targets", "sln/after.App.slnx.targets"]],
  ])) {
    for (const name of names) {
      for (const value of ["<Project />", "<Project>\n</Project>"]) {
        const before = plan(args);
        assert.equal(before?.repeatable, true, name);
        fs.writeFileSync(path.join(root, name), value);
        assert.notEqual(plan(args)?.stamp, before.stamp, args.join(" ") + ": " + name);
      }
    }
  }
  // A project named through a link is also walked from where it really is: here a junction to a folder deeper in the
  // working folder, whose folders above it aren't the link's.
  fs.mkdirSync(path.join(root, "deep", "er", "real"), { recursive: true });
  fs.writeFileSync(path.join(root, "deep", "er", "real", "R.csproj"), "");
  fs.symlinkSync(path.join(root, "deep", "er", "real"), path.join(root, "linked"), "junction");
  for (const name of ["deep/Directory.Build.props", "deep/er/global.json"]) {
    for (const value of ["<Project />", "<Project>\n</Project>"]) {
      const before = plan(["build", "linked/R.csproj"]);
      assert.equal(before?.repeatable, true, name);
      fs.writeFileSync(path.join(root, name), value);
      assert.notEqual(plan(["build", "linked/R.csproj"])?.stamp, before.stamp, "linked/R.csproj: " + name);
    }
  }
});

test("Run stamps MSBuild.rsp, every project file MSBuild picks up and a project's .user file, from the run folder and a named project's folder up, in any case", t => {
  const { root, tools, context } = fixture(t, { "app/App.csproj": "", "sub/Sub.csproj": "" });
  placeholder(tools, "dotnet");
  const plan = (/** @type {string[]} */ args, cwd = "app") => commandPlan(context, { program: "dotnet", args, cwd });
  // The third recheck's ordinary commands, and a project with none of these files: each repeats.
  /** @type {[string[], string, string[]][]} */
  const cases = [
    // MSBuild reads MSBuild.rsp beside the project as more of its command line, and imports App.csproj.user. With no
    // project named, it builds whichever file in the folder has an extension ending in "proj", or a solution or a
    // solution filter.
    [["build", "--no-restore"], "app", ["app/MSBuild.rsp", "app/App.csproj.user", "app/dirs.proj", "app/app.esproj", "app/db.sqlproj",
      "app/native.vcxproj", "app/app.msbuildproj", "app/x.v2proj", "app/x.my-proj", "app/App.slnf", "app/dirs.proj.user", "msbuild.rsp"]],
    [["test", "--no-restore"], "app", ["app/MSBUILD.RSP", "app/APP.CSPROJ.USER", "app/Build.PROJ"]],
    [["build", "sub/Sub.csproj", "--no-restore"], "", ["sub/MSBuild.rsp", "sub/Sub.csproj.user", "sub/dirs.proj", "MSBuild.rsp"]],
  ];
  for (const [args, cwd, names] of cases) {
    assert.equal(plan(args, cwd)?.repeatable, true, args.join(" "));
    for (const name of names) {
      for (const value of ["<Project />", "<Project>\n</Project>"]) {
        const before = plan(args, cwd);
        assert.equal(before?.repeatable, true, name);
        fs.writeFileSync(path.join(root, name), value);
        assert.notEqual(plan(args, cwd)?.stamp, before.stamp, args.join(" ") + ": " + name);
      }
      fs.rmSync(path.join(root, name));
    }
  }
  // Names MSBuild doesn't pick up change nothing.
  for (const name of ["app/x.projx", "app/x.proj2", "app/App.csproj.bak", "app/notes.txt"]) {
    const before = plan(["build", "--no-restore"]);
    fs.writeFileSync(path.join(root, name), "x");
    assert.equal(plan(["build", "--no-restore"])?.stamp, before?.stamp, name);
  }
});

test("Run stamps include conftest along each named pytest file, node and folder", t => {
  const { root, tools, context } = fixture(t, { "pytest.ini": "", "a/b/test_x.py": "", "c/test_y.py": "", "d/test_z.py": "" });
  placeholder(tools, "python");
  const plan = () => commandPlan(context, { program: "python", args: ["-m", "pytest", "-q", "a/b/test_x.py::test_x", "c", "d/test_z.py"] });
  for (const name of ["a", "a/b", "c", "d"]) {
    for (const value of ["first", "other"]) {
      // The folder collects files nothing stamps, so the run can't repeat, but its card's plan must still match at the start.
      const before = plan();
      assert.equal(before?.repeatable, false);
      fs.writeFileSync(path.join(root, name, "conftest.py"), value);
      assert.notEqual(plan()?.stamp, before.stamp, name);
    }
  }
});

test("Run repeats pytest only for named test files, with the config files on their way stamped", t => {
  const { root, tools, context } = fixture(t, { "pytest.ini": "", "tests/sub/test_a.py": "", "tests/test_b.py": "" });
  placeholder(tools, "python");
  placeholder(tools, "pytest");
  fs.symlinkSync(tools, path.join(root, "linked"), "junction");
  const plan = (/** @type {string[]} */ args, program = "python") =>
    commandPlan(context, { program, args: program === "python" ? ["-m", "pytest", ...args] : args });
  // No target or a folder collects files nothing stamps. A path an option may take isn't a target, and one outside
  // the working folder can load anything.
  for (const args of [[], ["-q"], ["tests"], ["-q", "tests/sub/test_a.py", "tests"], ["--ignore", "tests/test_b.py"],
    ["-k", "tests/test_b.py"], ["-c=../evil.ini", "tests/test_b.py"], ["--rootdir=linked", "tests/test_b.py"],
    ["--confcutdir=" + path.dirname(root), "tests/test_b.py"], ["-x", "-k", "fast", "tests/test_b.py::test_b"],
    ["--tb=short", "-W=error::DeprecationWarning", "tests/test_b.py"]]) assert.equal(plan(args)?.repeatable, false, args.join(" "));
  for (const args of [["tests/test_b.py"], ["-q", "tests/test_b.py"], ["-x", "-vv", "--lf", "tests/test_b.py::test_b"],
    ["-qx", "--strict-markers", "tests/test_b.py", "tests/sub/test_a.py"]]) assert.equal(plan(args)?.repeatable, true, args.join(" "));
  assert.equal(plan(["tests/test_b.py"], "pytest")?.repeatable, true);
  assert.equal(plan([], "pytest")?.repeatable, false);
  // Config files between a named file and the working folder, created or changed, change the stamp. pytest 9 reads
  // pytest.toml and .pytest.toml before all the others.
  for (const name of ["tests/pytest.ini", "tests/sub/.pytest.ini", "tests/sub/pyproject.toml", "tests/tox.ini", "tests/sub/setup.cfg",
    "pytest.toml", ".pytest.toml", "tests/pytest.toml", "tests/sub/.pytest.toml"]) {
    for (const value of ["first", "other"]) {
      const before = plan(["tests/sub/test_a.py"]);
      assert.equal(before?.repeatable, true, name);
      fs.writeFileSync(path.join(root, name), value);
      assert.notEqual(plan(["tests/sub/test_a.py"])?.stamp, before.stamp, name);
    }
  }
});

test("F2: pytest and unittest repeat only with flags that take no value: any other option, attached or apart, asks each time", t => {
  const { root, tools, context } = fixture(t, { "tests/test_a.py": "def test_one(): pass\n", "cfg/other.ini": "[pytest]\n", "cfg/pytest.ini": "[pytest]\n" });
  placeholder(tools, "python");
  placeholder(tools, "pytest");
  const out = path.join(path.dirname(root), path.basename(root) + " out");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const evil = path.join(out, "evil.ini");
  fs.writeFileSync(evil, "[pytest]\n");
  const outside = "../" + path.basename(out) + "/evil.ini";
  const plan = (/** @type {string[]} */ args, program = "pytest") =>
    commandPlan(context, { program, args: program === "python" ? ["-m", "pytest", ...args] : args });
  // The review's probe lines, with the file each one names: neither was stamped, and each stayed repeatable.
  for (const [args, file] of /** @type {[string[], string][]} */ ([
    [["tests/test_a.py", "-c" + outside], evil],
    [["-c" + outside, "-q", "tests/test_a.py"], evil],
    [["tests/test_a.py", "-ccfg/other.ini"], path.join(root, "cfg", "other.ini")],
    [["tests/test_a.py", "--rootdir=cfg"], path.join(root, "cfg", "pytest.ini")],
    [["-o=addopts=tests", "tests/test_a.py"], path.join(root, "cfg", "pytest.ini")],
    [["-o", "addopts=-c" + outside, "tests/test_a.py"], evil],
    [["-c=" + outside, "tests/test_a.py"], evil],
    [["-c", outside, "tests/test_a.py"], evil],
    [["-k", "expr", "tests/test_a.py"], evil],
    [["--", "tests/test_a.py"], evil],
    [["-p", "plugin", "tests/test_a.py"], evil],
    [["-qc", "cfg/other.ini", "tests/test_a.py"], evil],
  ])) {
    const before = plan(args);
    assert.equal(before?.repeatable, false, args.join(" "));
    fs.writeFileSync(file, "[pytest]\naddopts = -p evil\n");
    assert.equal(plan(args)?.repeatable, false, args.join(" "));
    fs.writeFileSync(file, "[pytest]\n");
  }
  assert.equal(plan(["tests/test_a.py", "-c" + outside], "python")?.repeatable, false);
  // Ordinary runs, with flags alone or clustered, still repeat, through either program and unittest too.
  for (const args of [["tests/test_a.py"], ["-q", "tests/test_a.py"], ["tests/test_a.py::test_one", "-vv", "-x"], ["-qx", "--lf", "tests/test_a.py"],
    ["--quiet", "--exitfirst", "--strict-markers", "--disable-warnings", "tests/test_a.py"]]) {
    for (const program of ["pytest", "python"]) assert.equal(plan(args, program)?.repeatable, true, program + " " + args.join(" "));
  }
  const unittest = (/** @type {string[]} */ args) => commandPlan(context, { program: "python", args: ["-m", "unittest", ...args] });
  assert.equal(unittest(["-v", "tests/test_a.py"])?.repeatable, true);
  for (const args of [["-k", "one", "tests/test_a.py"], ["-b", "tests/test_a.py"], ["--durations", "3", "tests/test_a.py"]]) {
    assert.equal(unittest(args)?.repeatable, false, "unittest " + args.join(" "));
  }
});

test("F2: every pytest or unittest word that is no flag must be a saved test file, named by a path that leads to it", t => {
  const { root, tools, context } = fixture(t, {
    "tests/test_a.py": "", "sub/evil.py": "", "sub.evil": "", "a.b/test_x.py": "", "a/b/test_x.py": "", "@args.txt": "-p evil\n",
    "tests/test.x.py": "", "tests/doc.txt": "", "x.py": "-p evil\n", "@x.py": "",
  });
  placeholder(tools, "python");
  placeholder(tools, "pytest");
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "evil.py"), "");
  fs.symlinkSync(out, path.join(root, "linkpkg"), "junction");
  const unittest = (/** @type {string[]} */ args) => commandPlan(context, { program: "python", args: ["-m", "unittest", ...args] });
  const pytest = (/** @type {string[]} */ args) => commandPlan(context, { program: "pytest", args });
  // The recheck's lines: unittest imports sub/evil.py, or evil.py outside through the junction, beside the named file.
  for (const args of [["tests/test_a.py", "sub.evil"], ["tests/test_a.py", "linkpkg.evil"]]) {
    const before = unittest(args);
    assert.equal(before?.repeatable, false, args.join(" "));
    fs.writeFileSync(path.join(root, "sub", "evil.py"), "# Edit");
    assert.equal(unittest(args)?.repeatable, false, args.join(" "));
  }
  // A word that names no file, a file unittest would import by another name (a file without .py is a module name to
  // it, and a dot in a folder's name splits it), or pytest's file of more arguments.
  for (const args of [["tests/test_a.py", "missing.py"], ["tests/test_a.py", "sub.evil"], ["tests/test_a.py", "a.b/test_x.py"],
    ["discover"], ["tests.test_a"], ["tests/test_a.py::x"]]) assert.equal(unittest(args)?.repeatable, false, "unittest " + args.join(" "));
  // pytest reads `@x.py` as the file of arguments x.py, even beside a file named "@x.py", which a saved test file would be.
  for (const args of [["tests/test_a.py", "missing.py"], ["tests/test_a.py", "@args.txt"], ["tests/test_a.py", "@x.py"], ["tests/test.x.py"],
    ["tests/doc.txt"], ["tests/test_a.py", "missing.py::test"]]) assert.equal(pytest(args)?.repeatable, false, "pytest " + args.join(" "));
  // Ordinary runs still repeat.
  for (const args of [["tests/test_a.py"], ["./tests/test_a.py", "-v"], ["tests/test_a.py", "a/b/test_x.py"]]) {
    assert.equal(unittest(args)?.repeatable, true, "unittest " + args.join(" "));
  }
  for (const args of [["tests/test_a.py::test_one"], ["a.b/test_x.py"], ["-q", "tests/test_a.py", "a/b/test_x.py::test_x"]]) {
    assert.equal(pytest(args)?.repeatable, true, "pytest " + args.join(" "));
  }
});

test("F2: cargo, go, dotnet and npm checks repeat only with options that name no file, folder, configuration or program", t => {
  const { root, tools, context } = fixture(t, {
    "crate/Cargo.toml": "", "crate/sub/Cargo.toml": "", "crate/cfg/extra.toml": "", "gomod/go.mod": "", "gomod/pkg/a.go": "",
    // dotnet reads `@x.rsp` as the response file x.rsp, even beside a file named "@x.rsp", which a saved target would be.
    "app/App.sln": "", "app/App.csproj": "", "app/sub/Other.csproj": "", "app/x.rsp": "", "app/@x.rsp": "",
    "package.json": JSON.stringify({ scripts: { test: "node t.js", lint: "node l.js" } }), "other/package.json": "{}",
  });
  for (const name of ["cargo", "go", "dotnet", "npm"]) placeholder(tools, name);
  const away = path.join(path.dirname(root), path.basename(root) + " elsewhere");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  /** @type {[string, string[], string][]} */
  const repeats = [
    ["cargo", ["test"], "crate"], ["cargo", ["test", "--release", "-q", "--workspace", "--all-features", "--locked"], "crate"],
    ["cargo", ["test", "-p", "core", "--features", "a,b", "-j4", "--test=api"], "crate"],
    ["cargo", ["test", "--", "--nocapture", "--test-threads=1"], "crate"], ["cargo", ["check", "--all-targets"], "crate"],
    ["cargo", ["clippy", "--all-targets", "--", "-D", "warnings", "-Wclippy::pedantic", "--allow=dead_code"], "crate"],
    ["cargo", ["build", "-r", "--message-format", "short"], "crate"],
    ["go", ["test", "./..."], "gomod"], ["go", ["test", "-v", "-race", "-count=1", "-run", "TestX", "./pkg"], "gomod"],
    ["go", ["vet", "./..."], "gomod"],
    ["dotnet", ["test"], "app"], ["dotnet", ["test", "App.sln", "-c", "Release", "--no-restore", "--filter", "Name~X"], "app"],
    ["dotnet", ["build", "App.csproj", "--configuration=Debug", "-v", "q", "--nologo"], "app"],
    ["npm", ["test"], ""], ["npm", ["run", "lint", "--silent"], ""],
  ];
  for (const [program, args, cwd] of repeats) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + args.join(" "));
  /** @type {[string, string[], string][]} */
  const asks = [
    ["cargo", ["test", "--config", away + "/evil.toml"], "crate"], ["cargo", ["test", "--config=cfg/extra.toml"], "crate"],
    ["cargo", ["test", "--config", "build.rustc-wrapper='w.exe'"], "crate"], ["cargo", ["test", "--manifest-path", "sub/Cargo.toml"], "crate"],
    ["cargo", ["test", "--manifest-path=" + away + "/Cargo.toml"], "crate"], ["cargo", ["test", "-Zunstable-options", "-C", "sub"], "crate"],
    ["cargo", ["test", "-C../elsewhere"], "crate"], ["cargo", ["test", "--target", "x.json"], "crate"],
    ["cargo", ["test", "--target-dir", away], "crate"], ["cargo", ["build", "--", "x"], "crate"],
    ["cargo", ["clippy", "--", "--extern", "m=x.dll"], "crate"], ["cargo", ["clippy", "--", "-Clinker=x.exe"], "crate"],
    // A word after clippy's "--" that no lint level takes is a file the compiler reads.
    ["cargo", ["clippy", "--", "-D", "warnings", "x.rs"], "crate"], ["cargo", ["clippy", "--", away + "/x.rs"], "crate"],
    ["go", ["test", "-C", away, "./..."], "gomod"], ["go", ["test", "-modfile=" + away + "/go.mod", "./..."], "gomod"],
    ["go", ["test", "-exec", "x.exe", "./..."], "gomod"], ["go", ["test", "-toolexec=x", "./..."], "gomod"],
    ["go", ["test", away + "/..."], "gomod"], ["go", ["test", "-overlay", "o.json", "./..."], "gomod"],
    ["go", ["vet", "-vettool=x", "./..."], "gomod"],
    ["dotnet", ["test", "sub"], "app"], ["dotnet", ["test", away + "/X.csproj"], "app"], ["dotnet", ["build", "-p:Imp=x.targets"], "app"],
    ["dotnet", ["build", "/p:Imp=x.targets"], "app"], ["dotnet", ["build", "@x.rsp"], "app"], ["dotnet", ["test", "--settings", "s.runsettings"], "app"],
    ["dotnet", ["test", "--", "RunConfiguration.TestAdaptersPaths=x"], "app"], ["dotnet", ["test", "--logger", "x"], "app"],
    ["npm", ["test", "--prefix", "other"], ""], ["npm", ["test", "--prefix=" + away], ""], ["npm", ["test", "-C", "other"], ""],
    ["npm", ["run", "lint", "--userconfig", away + "/.npmrc"], ""], ["npm", ["test", "--script-shell=x.exe"], ""],
    ["npm", ["test", "-w", "other"], ""], ["npm", ["test", "--workspaces"], ""],
    // Words the test binary or the script reads that nothing here checks.
    ["cargo", ["test", "-p", "core", "--features", "a,b/c", "-j4", "--test=api", "name_filter"], "crate"],
    ["cargo", ["test", "--", "--nocapture", "--test-threads=1", "../anything"], "crate"],
    ["go", ["test", "./...", "-args", "-update", "../x"], "gomod"], ["npm", ["test", "--", "--watch=false", "--prefix=x"], ""],
  ];
  for (const [program, args, cwd] of asks) assert.equal(plan(program, args, cwd)?.repeatable, false, program + " " + args.join(" "));
});

test("F2: a valued option's value is a plain name or number, written after = or as the next word, and any word no option or saved file accounts for asks", t => {
  const { root, tools, context } = fixture(t, {
    "crate/Cargo.toml": "", "app/App.sln": "", "app/App.csproj": "", "gomod/go.mod": "", "gomod/pkg/a.go": "",
    "package.json": JSON.stringify({ scripts: { test: "node t.js", lint: "node l.js" } }), "t.js": "", "tests/a.test.js": "",
  });
  for (const name of ["cargo", "go", "dotnet", "npm"]) placeholder(tools, name);
  const away = path.basename(root) + " outside";
  const out = path.join(path.dirname(root), away);
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  for (const name of ["evil.toml", "Cargo.toml", "clippy.rsp", "evil.rsp"]) fs.writeFileSync(path.join(out, name), "");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  /** @type {[string, string[], string][]} */
  const asks = [
    // The recheck's lines: cargo's -p, --bin, --test, --example and --bench may have no value, so the option after one
    // reaches cargo; dotnet and the compiler behind clippy read a response file's words as more options.
    ["cargo", ["check", "--package", "--config=../" + away + "/evil.toml", "-p", "inner"], "crate"],
    ["cargo", ["check", "--bin", "--config=../" + away + "/evil.toml", "--bin", "inner"], "crate"],
    ["cargo", ["check", "--package", "--manifest-path=../" + away + "/Cargo.toml", "-p", "outer"], "crate"],
    ["cargo", ["build", "--test", "--config=build.rustc-wrapper=w"], "crate"], ["cargo", ["test", "--example", "-C../" + away], "crate"],
    ["cargo", ["test", "--bench", "--target=x.json"], "crate"],
    ["dotnet", ["build", "--no-restore", "-c", "@../" + away + "/evil.rsp"], "app"],
    ["dotnet", ["test", "--no-restore", "-c", "@../" + away + "/evil.rsp"], "app"],
    ["dotnet", ["test", "-f", "@../" + away + "/evil.rsp"], "app"], ["dotnet", ["test", "-v", "@../" + away + "/evil.rsp"], "app"],
    ["dotnet", ["test", "--filter", "@../" + away + "/evil.rsp"], "app"],
    ["cargo", ["clippy", "--", "-D", "@../" + away + "/clippy.rsp"], "crate"], ["cargo", ["clippy", "--", "-W", "@x.rsp"], "crate"],
    ["cargo", ["clippy", "--", "--deny", "@x.rsp"], "crate"],
    // A value missing, empty, or one that is a flag, a response file, a switch or a path, in either form.
    ["cargo", ["test", "-p"], "crate"], ["cargo", ["test", "--profile="], "crate"], ["cargo", ["test", "-p=../x"], "crate"],
    ["cargo", ["test", "-p../x"], "crate"], ["cargo", ["test", "--features", "a,b/c"], "crate"], ["cargo", ["test", "-j", "-1"], "crate"],
    ["cargo", ["test", "--profile=@x"], "crate"], ["cargo", ["test", "--message-format", "C:x"], "crate"],
    ["dotnet", ["test", "-c"], "app"], ["dotnet", ["test", "-c", "-p:Imp=x.targets"], "app"], ["dotnet", ["test", "-c", "/p:Imp=x.targets"], "app"],
    ["dotnet", ["test", "--configuration=@x.rsp"], "app"], ["dotnet", ["test", "--filter", "a\\b"], "app"], ["dotnet", ["test", "-c:Release"], "app"],
    ["go", ["test", "-run", "-exec=x", "./..."], "gomod"], ["go", ["test", "./...", "-count"], "gomod"],
    ["go", ["test", "-tags=a/b", "./..."], "gomod"], ["go", ["test", "-run=@x", "./..."], "gomod"], ["go", ["test", "-v=true", "./..."], "gomod"],
    // --filter is dotnet test's: dotnet build hands it to MSBuild, which knows no such switch.
    ["dotnet", ["build", "--filter", "Name~X"], "app"], ["dotnet", ["build", "--no-restore", "--filter=Name=X"], "app"],
    // After cargo test's "--" only libtest's own options; after clippy's only lint levels; after npm's only saved files.
    ["cargo", ["test", "--", "--logfile", "x.log"], "crate"], ["cargo", ["test", "--", "-Z", "unstable-options"], "crate"],
    ["cargo", ["test", "--", "--test-threads", "-q"], "crate"],
    ["cargo", ["test", "--", "@x.args"], "crate"],
    ["cargo", ["clippy", "--", "-D"], "crate"], ["cargo", ["clippy", "--", "-D", "../x"], "crate"],
    ["cargo", ["clippy", "--", "-D", "warnings", "--", "x"], "crate"], ["cargo", ["clippy", "--", "-D@x.rsp"], "crate"],
    // A second "--", with nothing after it that asks of itself.
    ["cargo", ["test", "--", "--nocapture", "--", "--nocapture"], "crate"], ["cargo", ["clippy", "--", "-D", "warnings", "--"], "crate"],
    ["npm", ["test", "foo"], ""], ["npm", ["test", "--sil"], ""], ["npm", ["test", "--", "--silent"], ""], ["npm", ["run", "lint", "@x"], ""],
    ["npm", ["test", "--", "missing.js"], ""],
  ];
  for (const [program, args, cwd] of asks) assert.equal(plan(program, args, cwd)?.repeatable, false, program + " " + args.join(" "));
  /** @type {[string, string[], string][]} */
  const repeats = [
    ["cargo", ["test", "-p", "core", "--features", "a,b", "-j4", "--test=api"], "crate"], ["cargo", ["test", "-pcore"], "crate"],
    ["cargo", ["test", "-p=core"], "crate"], ["cargo", ["test", "--package=core", "-p", "other", "-Fa,b"], "crate"],
    ["cargo", ["check", "--bin", "inner", "--release"], "crate"],
    ["cargo", ["test", "--", "--nocapture", "--test-threads=1", "--exact", "--include-ignored", "-q", "--skip", "slow"], "crate"],
    ["cargo", ["clippy", "--all-targets", "--", "-D", "warnings", "-Wclippy::pedantic", "--allow=dead_code", "--cap-lints", "warn"], "crate"],
    ["dotnet", ["test", "App.sln", "-c", "Release", "--no-restore", "--filter", "Name~X"], "app"],
    ["dotnet", ["build", "App.csproj", "--configuration=Debug", "-v", "q", "--nologo"], "app"], ["dotnet", ["test", "-f", "net8.0"], "app"],
    ["go", ["test", "-v", "-race", "-count=1", "-run", "TestX", "./pkg"], "gomod"], ["go", ["test", "-run=TestX", "-timeout", "30s", "./..."], "gomod"],
    ["npm", ["test"], ""], ["npm", ["test", "-s"], ""], ["npm", ["run", "lint", "--silent", "--if-present"], ""],
    ["npm", ["test", "--", "tests/a.test.js"], ""], ["npm", ["t", "t.js"], ""],
  ];
  for (const [program, args, cwd] of repeats) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + args.join(" "));
  // A saved file a script is given is stamped like any other.
  const before = plan("npm", ["test", "--", "tests/a.test.js"]);
  fs.writeFileSync(path.join(root, "tests", "a.test.js"), "// Edit");
  assert.notEqual(plan("npm", ["test", "--", "tests/a.test.js"])?.stamp, before?.stamp);
});

test("A plain value is ASCII letters, digits and _ at both ends and . - + between; only cargo's features, go's tags, clippy's lint names and dotnet's filter take more", t => {
  const { root, tools, context } = fixture(t, {
    "crate/Cargo.toml": "", "app/App.csproj": "", "app/evil.props": "", "gomod/go.mod": "", "gomod/pkg/a.go": "",
    "verify.cjs": "", "build.ps1": "", "check.py": "",
  });
  for (const name of ["cargo", "go", "dotnet", "node", "pwsh", "python"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  /** @type {[string, string[], string][]} */
  const asks = [
    // The third recheck's lines: dotnet gives -c and -f to MSBuild as properties, which ";" and "," separate, so a second
    // property can import a file nothing stamps or set a command to run.
    ["dotnet", ["build", "--no-restore", "-c", "Release;_DirectoryBuildPropsFile=evil.props"], "app"],
    ["dotnet", ["test", "--no-restore", "-c", "Release;_DirectoryBuildPropsFile=evil.props"], "app"],
    ["dotnet", ["build", "--no-restore", "-c", "Release,_DirectoryBuildPropsFile=evil.props"], "app"],
    ["dotnet", ["build", "--no-restore", "-f", "net10.0;_DirectoryBuildPropsFile=evil.props"], "app"],
    ["dotnet", ["test", "--no-restore", "-f", "net10.0;_DirectoryBuildPropsFile=evil.props"], "app"],
    ["dotnet", ["build", "--no-restore", "-c", "Release;PreBuildEvent=echo x"], "app"],
    ["dotnet", ["build", "--no-restore", "-c=Release;CustomProp=x"], "app"],
    // ";", "," or "=" in -c, -f or -v, written either way.
    ["dotnet", ["test", "-c", "Release=x"], "app"], ["dotnet", ["test", "-f", "net8.0,x"], "app"], ["dotnet", ["test", "-f=net8.0=x"], "app"],
    ["dotnet", ["test", "-v", "q;x"], "app"], ["dotnet", ["test", "--configuration=Release,X=1"], "app"],
    ["dotnet", ["test", "--framework", "net8.0;X=1"], "app"],
    // A trailing dot or space, or a leading dot, which Windows drops or reads apart from the name.
    ["dotnet", ["test", "-c", "Release."], "app"], ["dotnet", ["test", "-c", "Release "], "app"], ["dotnet", ["test", "-c", ".Release"], "app"],
    ["cargo", ["test", "-p", "core."], "crate"], ["cargo", ["test", "--features", "a,b "], "crate"], ["go", ["test", "-timeout", "30s.", "./..."], "gomod"],
    // A colon anywhere: a drive (C:x), a stream (a.txt:s), PowerShell's -Name:value; a lint name's colons come in twos.
    ["dotnet", ["test", "-c", "C:x"], "app"], ["dotnet", ["test", "-c", "a:b"], "app"], ["cargo", ["test", "--profile=a:b"], "crate"],
    ["dotnet", ["test", "-f", "net8.0:x"], "app"], ["cargo", ["clippy", "--", "-W", "clippy:pedantic"], "crate"],
    ["cargo", ["clippy", "--", "-W", "clippy:::pedantic"], "crate"], ["cargo", ["clippy", "--", "-D", "::warnings"], "crate"],
    // Anything not ASCII, such as the dashes PowerShell reads as "-" (U+2013, U+2014, U+2015) at the start of a word.
    ["dotnet", ["test", "-c", "Rel\u00e9ase"], "app"], ["dotnet", ["test", "-c", "\u2013Release"], "app"],
    ["dotnet", ["test", "-c", "\u2014Release"], "app"], ["dotnet", ["test", "-c", "\u2015Release"], "app"],
    ["go", ["test", "-run", "Test\u0130", "./..."], "gomod"], ["cargo", ["test", "-p", "\uff43ore"], "crate"],
    // A space between names.
    ["dotnet", ["test", "-c", "Release X"], "app"], ["cargo", ["test", "--features", "a b"], "crate"],
    // Any other character: a regular expression, a package's version, a variable, a glob (outside the options whose own
    // sets take a pattern or a version).
    ["go", ["test", "-count", "^1$", "./..."], "gomod"], ["go", ["test", "-timeout", "1s|2s", "./..."], "gomod"],
    ["cargo", ["test", "--bin", "core@1.0"], "crate"], ["dotnet", ["test", "-c", "$(X)"], "app"], ["dotnet", ["test", "-c", "%X%"], "app"],
    ["cargo", ["test", "--test", "a*"], "crate"],
    // Each extra set belongs to its options only: a comma for features and tags, "::" for lint names, the filter's
    // operators for --filter.
    ["cargo", ["test", "-p", "a,b"], "crate"], ["go", ["test", "-run", "TestA,TestB", "./..."], "gomod"], ["dotnet", ["test", "-c", "Release,Debug"], "app"],
    ["dotnet", ["test", "--filter", "Name~X,Y"], "app"], ["cargo", ["test", "-p", "clippy::x"], "crate"], ["dotnet", ["test", "--filter", "Ns::X"], "app"],
    ["dotnet", ["test", "-c", "Release|x"], "app"], ["cargo", ["test", "--features", "a=b"], "crate"], ["go", ["test", "-tags", "a|b", "./..."], "gomod"],
    ["cargo", ["clippy", "--", "--cap-lints", "clippy::x"], "crate"], ["cargo", ["clippy", "--", "-D", "a,b"], "crate"],
    // The extras sit between the ends.
    ["cargo", ["test", "--features", ",a"], "crate"], ["cargo", ["test", "-F", "a,"], "crate"], ["dotnet", ["test", "--filter", "|Name=X"], "app"],
    ["dotnet", ["test", "--filter", "Name="], "app"], ["dotnet", ["test", "--filter", "!Name=X"], "app"],
    // A semicolon isn't one of the filter's operators, so it asks, like every character outside the filter's set.
    ["dotnet", ["test", "--filter", "Name~X;Y"], "app"], ["dotnet", ["test", "--filter=Name~X;Configuration=Debug"], "app"],
    ["dotnet", ["test", "--filter", "Name~X ; Y"], "app"],
  ];
  for (const [program, args, cwd] of asks) assert.equal(plan(program, args, cwd)?.repeatable, false, program + " " + JSON.stringify(args));
  // Control characters aren't plain either, and no command with one in a word is planned at all.
  for (const value of ["Rel\u0001ease", "Release\t", "Rele\u007fase", "Rel\u200eease"]) assert.equal(plan("dotnet", ["test", "-c", value], "app"), null);
  /** @type {[string, string[], string][]} */
  const repeats = [
    ["dotnet", ["test", "-c", "Release", "-f", "net8.0-windows10.0.19041.0", "-v", "minimal"], "app"], ["dotnet", ["build", "-c=Release_x64"], "app"],
    ["dotnet", ["test", "--filter", "FullyQualifiedName~Ns.Class"], "app"], ["dotnet", ["test", "--filter", "Name=X|Name=Y"], "app"],
    ["dotnet", ["test", "--filter=Category=Unit&Priority!=1"], "app"], ["dotnet", ["test", "--filter", "Name!~Slow"], "app"],
    ["dotnet", ["test", "--filter", "Priority=1&(Name=A|Name=B)&Category=C"], "app"],
    ["cargo", ["test", "--features", "a,b", "-Fserde,derive", "--features=x_y,z-w"], "crate"],
    ["cargo", ["test", "-p", "my-crate", "--profile", "release-lto", "-j", "4", "--test=api_v2"], "crate"],
    ["go", ["test", "-tags", "a,b", "-run", "Test_X", "./..."], "gomod"], ["go", ["test", "-tags=integration,linux", "-timeout=1m30s", "./..."], "gomod"],
    ["cargo", ["clippy", "--", "-Wclippy::pedantic", "-D", "clippy::all", "--allow=clippy::needless_return", "-A", "dead_code"], "crate"],
  ];
  for (const [program, args, cwd] of repeats) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + JSON.stringify(args));
  // At most 256 characters, in either form and in a script's words.
  for (const [args, repeatable] of /** @type {[string[], boolean][]} */ ([[["-p", "a".repeat(256)], true], [["-p", "a".repeat(257)], false],
    [["--profile=" + "b".repeat(256)], true], [["--profile=" + "b".repeat(257)], false]])) {
    assert.equal(plan("cargo", ["test", ...args], "crate")?.repeatable, repeatable, args[0] + " " + args.join("").length);
  }
  assert.equal(plan("node", ["verify.cjs", "c".repeat(256)])?.repeatable, true);
  assert.equal(plan("node", ["verify.cjs", "c".repeat(257)])?.repeatable, false);
  // A script's own words are held to the same rule when they name no saved file.
  /** @type {[string, string[]][]} */
  const scripts = [
    ["pwsh", ["-File", "build.ps1", "\u2013Path:linked"]], ["pwsh", ["-File", "build.ps1", "\u2013Path", "x"]],
    ["pwsh", ["-File", "build.ps1", "\u2014Path", "x"]], ["pwsh", ["-File", "build.ps1", "\u2015Path", "x"]],
    ["pwsh", ["-File", "build.ps1", "-Name", "C:x"]], ["node", ["verify.cjs", "na\u00efve"]], ["python", ["check.py", "a\u2010b"]],
    ["node", ["verify.cjs", "key=value"]], ["node", ["verify.cjs", "a b"]], ["node", ["verify.cjs", "x."]], ["node", ["verify.cjs", "x "]],
    ["node", ["verify.cjs", "a:b"]], ["node", ["verify.cjs", "--name=a;b"]], ["python", ["check.py", "--n", "a,,b"]],
  ];
  for (const [program, args] of scripts) assert.equal(plan(program, args)?.repeatable, false, program + " " + JSON.stringify(args));
  for (const args of [["verify.cjs", "name", "--n=3", "x_1.2-b+c"], ["verify.cjs", "--mode", "fast"]]) {
    assert.equal(plan("node", args)?.repeatable, true, args.join(" "));
  }
});

test("A path a command names asks when any of its names ends in a dot or a space or holds a colon, which Windows reads apart from Node.js", t => {
  const { root, tools, context } = fixture(t, {
    "verify.cjs": "", "check.py": "", "readfile.py": "", "check.ps1": "", "readfile.ps1": "", "foo.txt": "FOO", "sub/x.json": "{}",
    "App.csproj": "", "package.json": JSON.stringify({ scripts: { test: "node verify.cjs" } }), "gomod/go.mod": "", "gomod/pkg/a.go": "",
  });
  for (const name of ["node", "python", "pwsh", "dotnet", "npm", "go"]) placeholder(tools, name);
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "secret.txt"), "");
  for (const link of ["outlink", "long_junction_name", "gomod/linkdir"]) fs.symlinkSync(out, path.join(root, link), "junction");
  // Node.js reads "foo.txt." as a file of that name, which here is another file; Windows programs read foo.txt. A colon
  // names a stream of foo.txt.
  const odd = (/** @type {string} */ name) => (win ? "\\\\?\\" : "") + path.join(root, name);
  fs.writeFileSync(odd("foo.txt."), "ODD");
  fs.writeFileSync(odd("App.csproj."), "");
  fs.mkdirSync(odd("sub."));
  fs.writeFileSync(odd("sub./x.json"), "{}");
  fs.writeFileSync(path.join(root, "foo.txt:stream"), "");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  /** @type {[string, string[], string?][]} */
  const asks = [
    // The third recheck's lines: outlink and long_junction_name are junctions to a folder outside the working folder.
    ["python", ["check.py", "outlink."]], ["python", ["check.py", "outlink "]], ["pwsh", ["-NoProfile", "-File", "check.ps1", "outlink."]],
    ["python", ["readfile.py", "foo.txt."]], ["python", ["readfile.py", "foo.txt "]], ["pwsh", ["-NoProfile", "-File", "readfile.ps1", "foo.txt."]],
    ["node", ["verify.cjs", "foo.txt:stream"]], ["python", ["readfile.py", "foo.txt:stream"]],
    ["go", ["test", "./linkdir."], "gomod"], ["go", ["test", "./linkdir./..."], "gomod"], ["go", ["test", "./linkdir /..."], "gomod"],
    // The same in a folder's name, a flag's value, a target, and the other ways a go pattern names a folder.
    ["node", ["verify.cjs", "sub./x.json"]], ["node", ["verify.cjs", "--input=foo.txt."]], ["dotnet", ["build", "App.csproj."]],
    ["npm", ["test", "--", "foo.txt."]], ["npm", ["test", "--", "foo.txt:stream"]], ["go", ["test", "./pkg:x"], "gomod"],
    ["go", ["test", "./pkg./..."], "gomod"], ["go", ["test", ".\\linkdir.\\..."], "gomod"],
    ["go", ["test", path.join(root, "gomod", "linkdir.") + path.sep + "..."], "gomod"],
  ];
  // Where the volume keeps short names, the junction's 8.3 name, which leads outside with or without the dot.
  if (fs.existsSync(path.join(root, "LONG_J~1"))) asks.push(["python", ["check.py", "LONG_J~1."]], ["python", ["check.py", "LONG_J~1"]]);
  for (const [program, args, cwd] of asks) assert.equal(plan(program, args, cwd)?.repeatable, false, program + " " + JSON.stringify(args));
  for (const [program, args, cwd] of /** @type {[string, string[], string?][]} */ ([
    ["python", ["readfile.py", "foo.txt"]], ["node", ["verify.cjs", "sub/x.json"]], ["dotnet", ["build", "App.csproj"]],
    ["npm", ["test", "--", "foo.txt"]], ["go", ["test", "./pkg"], "gomod"], ["go", ["test", "./pkg/..."], "gomod"],
    ["go", ["test", "./pkg/../pkg"], "gomod"],
  ])) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + JSON.stringify(args));
});

test("F2: a remembered go check names local packages whose folders, and all below a /..., stay inside the working folder", t => {
  const { root, tools, context } = fixture(t, { "gomod/go.mod": "", "gomod/pkg/a.go": "", "gomod/pkg/deep/b.go": "", "gomod/main_test.go": "" });
  placeholder(tools, "go");
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "a.go"), "");
  const plan = (/** @type {string[]} */ args, cwd = "gomod") => commandPlan(context, { program: "go", args, cwd });
  for (const args of [["test", "./..."], ["test", "./pkg/..."], ["vet", "./pkg"], ["build", ".", "./pkg/deep"], ["test", "main_test.go"]]) {
    assert.equal(plan(args)?.repeatable, true, args.join(" "));
  }
  // The recheck's lines: a junction to a folder outside, reached by a pattern. go 1.23 and later on Windows walks into
  // junctions below a /..., so one anywhere there asks too, but not where go never looks.
  fs.symlinkSync(out, path.join(root, "gomod", "link"), "junction");
  fs.symlinkSync(out, path.join(root, "gomod", "pkg", "_skipped"), "junction");
  fs.symlinkSync(out, path.join(root, "gomod", "pkg", "testdata"), "junction");
  for (const args of [["test", "./link/..."], ["build", "./link/..."], ["vet", "./link/..."], ["test", "./link"], ["test", "./..."],
    ["test", ".\\link\\..."], ["test", "./link/a.go"], ["test", path.join(root, "gomod", "link", "...")]]) {
    const before = plan(args);
    assert.equal(before?.repeatable, false, args.join(" "));
    fs.writeFileSync(path.join(out, "a.go"), "package outside\n");
    assert.equal(plan(args)?.repeatable, false, args.join(" "));
  }
  for (const args of [["test", "./pkg/..."], ["test", "./pkg"], ["test", path.join(root, "gomod", "pkg", "...")]]) {
    assert.equal(plan(args)?.repeatable, true, args.join(" "));
  }
  // Import paths that aren't local are found through the module, GOPATH or GOROOT; a ... anywhere but as a whole last
  // part matches names nothing here lists. "./p...g" matches pkg, and is a name Windows would keep, unlike "./pk...".
  for (const args of [["test", "fmt"], ["test", "all"], ["test", "std"], ["test", "example.invalid/x/..."], ["test", "..."],
    ["test", "./pk..."], ["test", "./pkg/.../deep"], ["test", "./p...g"], ["test", "@x"], ["test", "pkg"]]) {
    assert.equal(plan(args)?.repeatable, false, args.join(" "));
  }
  // A link anywhere below a /... asks, and so does a folder too big to read through.
  fs.rmSync(path.join(root, "gomod", "link"));
  fs.symlinkSync(out, path.join(root, "gomod", "pkg", "deep", "inner"), "junction");
  assert.equal(plan(["test", "./pkg/..."])?.repeatable, false);
  assert.equal(plan(["test", "./pkg"])?.repeatable, true);
  fs.rmSync(path.join(root, "gomod", "pkg", "deep", "inner"));
  assert.equal(plan(["test", "./pkg/..."])?.repeatable, true);
  const many = path.join(root, "gomod", "many"), list = fs.readdirSync;
  fs.mkdirSync(many);
  const file = { isDirectory: () => false, isFile: () => true };
  t.mock.method(fs, "readdirSync", (/** @type {string} */ dir, /** @type {any} */ options) => dir === many
    ? Array.from({ length: 20001 }, (_, i) => ({ ...file, name: i + ".txt" })) : list(dir, options));
  assert.equal(plan(["test", "./..."])?.repeatable, false);
  assert.equal(plan(["test", "./pkg/..."])?.repeatable, true);
});

test("A go check reads its packages' folders last, only while it can still repeat, and asks past 500 folders", t => {
  const { root, tools, context } = fixture(t, { "gomod/go.mod": "", "gomod/pkg/a.go": "", "gomod/many/a.go": "" });
  placeholder(tools, "go");
  const plan = (/** @type {string[]} */ args) => commandPlan(context, { program: "go", args, cwd: "gomod" });
  const list = fs.readdirSync, many = path.join(root, "gomod", "many");
  let reads = 0, folders = 0;
  const folder = { isDirectory: () => true, isFile: () => false };
  // `many` holds `folders` folders, each empty; the rest of the tree is as it is.
  t.mock.method(fs, "readdirSync", (/** @type {string} */ dir, /** @type {any} */ options) => {
    reads++;
    if (dir === many) return Array.from({ length: folders }, (_, i) => ({ ...folder, name: "p" + i }));
    return dir.startsWith(many + path.sep) ? [] : list(dir, options);
  });
  // A word that already makes the command ask, before or after the pattern, reads nothing: the third recheck measured
  // a whole tree read for a command that would ask anyway.
  for (const args of [["test", "-exec", "x", "./..."], ["test", "./...", "-exec", "x"], ["test", "./...", "--", "x"], ["test", "./...", "-v=true"]]) {
    reads = 0;
    assert.equal(plan(args)?.repeatable, false, args.join(" "));
    assert.equal(reads, 0, args.join(" "));
  }
  // Nor does a package that asks by its name alone, before or after one that would be read: every package's name is
  // checked before any folder is read.
  for (const args of [["test", "./...", "./away/../../.."], ["test", "./...", "fmt"], ["test", "./...", "./pk..."], ["test", "fmt", "./..."],
    ["test", "./many/...", "./pkg", "example.invalid/x"]]) {
    reads = 0;
    assert.equal(plan(args)?.repeatable, false, args.join(" "));
    assert.equal(reads, 0, args.join(" "));
  }
  reads = 0;
  assert.equal(plan(["test", "./..."])?.repeatable, true);
  assert.ok(reads > 0);
  // The walk lists at most 500 folders, the pattern's own among them, and asks at the 501st.
  folders = 499;
  assert.equal(plan(["test", "./many/..."])?.repeatable, true);
  folders = 500;
  reads = 0;
  assert.equal(plan(["test", "./many/..."])?.repeatable, false);
  assert.ok(reads <= 500, String(reads));
  // A package without "/..." lists its own folder only, however many it holds.
  folders = 5000;
  assert.equal(plan(["test", "./many"])?.repeatable, true);
});

test("A script's own arguments repeat as flags, plain values and saved files; a path outside the working folder or a response file asks", t => {
  // "@args" is also a saved file, which the script would get as a response file.
  const { root, tools, context } = fixture(t, { "verify.cjs": "", "data/in.json": "{}", "build.ps1": "", "check.py": "", "@args": "" });
  for (const name of ["node", "pwsh", "python"]) placeholder(tools, name);
  const away = path.basename(root) + " outside";
  const out = path.join(path.dirname(root), away);
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "x.json"), "{}");
  fs.symlinkSync(out, path.join(root, "linked"), "junction");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  /** @type {[string, string[], string?][]} */
  const repeats = [
    ["node", ["verify.cjs", "--fast"]], ["node", ["verify.cjs", "--n=3", "name"]], ["node", ["verify.cjs", "data/in.json"]],
    ["node", ["verify.cjs", "data"]], ["node", ["../verify.cjs", "in.json"], "data"], ["pwsh", ["-File", "build.ps1", "-Fast"]],
    ["pwsh", ["-NoProfile", "-File", "build.ps1", "-Name", "x"]], ["python", ["check.py", "-v", "--count=2"]],
    ["node", ["verify.cjs", "--input=data/in.json"]],
  ];
  for (const [program, args, cwd] of repeats) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + args.join(" "));
  /** @type {[string, string[], string?][]} */
  const asks = [
    ["node", ["verify.cjs", "../" + away + "/x.json"]], ["node", ["verify.cjs", path.join(out, "x.json")]], ["node", ["verify.cjs", "@args"]],
    ["node", ["verify.cjs", "--config=../" + away + "/x.json"]], ["node", ["verify.cjs", "--config", "../" + away + "/x.json"]],
    ["node", ["verify.cjs", "linked"]], ["node", ["verify.cjs", "linked/x.json"]], ["node", ["verify.cjs", "data/missing.json"]],
    ["node", ["verify.cjs", ".."]], ["pwsh", ["-File", "build.ps1", "-Path", "../x"]], ["pwsh", ["-File", "build.ps1", "-Name:x"]],
    ["python", ["check.py", "C:x"]], ["node", ["verify.cjs", "--input=data/missing.json"]], ["node", ["verify.cjs", "--input=linked/x.json"]],
    ["node", ["verify.cjs", "--input=@x"]],
    // "." and ".." are no plain names, and name folders, not saved files.
    ["node", ["verify.cjs", "."]], ["node", ["../verify.cjs", ".."], "data"],
  ];
  for (const [program, args, cwd] of asks) assert.equal(plan(program, args, cwd)?.repeatable, false, program + " " + args.join(" "));
  const before = plan("node", ["verify.cjs", "data/in.json"]);
  fs.writeFileSync(path.join(root, "data", "in.json"), "[]");
  assert.notEqual(plan("node", ["verify.cjs", "data/in.json"])?.stamp, before?.stamp);
});

test("A script's single-dash word is one letter, which takes no value in the same word; PowerShell's -File parameters keep their names", t => {
  const { root, tools, context } = fixture(t, { "verify.cjs": "", "script.py": "", "run.sh": "", "build.ps1": "", "cfg": "V1" });
  for (const name of ["node", "python", "bash", "sh", "pwsh", "powershell"]) placeholder(tools, name);
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.symlinkSync(out, path.join(root, "outlink"), "junction");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // The third recheck's lines: a script reads -coutlink as -c with a junction to a folder outside. It reads -ccfg as -c
  // with the value cfg, a saved file, which is now stamped as every ending of a short flag is (the test of short flags
  // run together, below).
  /** @type {[string, string[]][]} */
  const asks = [
    ["python", ["script.py", "-coutlink"]], ["node", ["verify.cjs", "-coutlink"]],
    ["sh", ["run.sh", "-coutlink"]], ["node", ["verify.cjs", "-c=cfg"]],
    ["python", ["script.py", "-c", "outlink"]], ["node", ["verify.cjs", "-1"]],
  ];
  for (const [program, args] of asks) assert.equal(plan(program, args)?.repeatable, false, program + " " + args.join(" "));
  /** @type {[string, string[]][]} */
  const repeats = [
    ["python", ["script.py", "-v"]], ["node", ["verify.cjs", "-c", "cfg"]], ["bash", ["run.sh", "-x", "--mode=fast"]], ["node", ["verify.cjs", "--config=cfg"]],
    ["pwsh", ["-File", "build.ps1", "-Fast", "-Name", "x"]], ["powershell", ["-NoProfile", "-File", "build.ps1", "-Configuration", "Release"]],
  ];
  for (const [program, args] of repeats) assert.equal(plan(program, args)?.repeatable, true, program + " " + args.join(" "));
  // A plain word that names a saved file is that file, stamped.
  for (const args of [["verify.cjs", "-c", "cfg"], ["verify.cjs", "cfg"]]) {
    const before = plan("node", args);
    fs.writeFileSync(path.join(root, "cfg"), "V2" + args.length);
    assert.notEqual(plan("node", args)?.stamp, before?.stamp, args.join(" "));
  }
});

test("Ordinary test selections repeat: go's name patterns and -cpu list, cargo's test names and name@version, dotnet's filter as written, a script's comma lists and short flags; the nearest shapes still ask", t => {
  const { root, tools, context } = fixture(t, {
    "crate/Cargo.toml": "", "app/App.csproj": "", "gomod/go.mod": "", "gomod/pkg/a.go": "",
    "verify.cjs": "", "check.py": "", "run.sh": "", "build.ps1": "", "cfg": "V1", "-vq": "",
  });
  for (const name of ["cargo", "go", "dotnet", "node", "python", "bash", "sh", "pwsh"]) placeholder(tools, name);
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.symlinkSync(out, path.join(root, "outlink"), "junction");
  // A link whose own name is a comma list of plain names that lead nowhere.
  fs.symlinkSync(out, path.join(root, "x,y"), "junction");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  /** @type {[string, string[], string?][]} */
  const repeats = [
    // go test gives -run, -skip and -bench to the test binary as a regular expression over test names, "/" splitting
    // subtests; -cpu is a list of GOMAXPROCS numbers. go reads no file, setting or option from either.
    ["go", ["test", "-run", "^TestX$", "./..."], "gomod"], ["go", ["test", "-run", "TestA|TestB", "./..."], "gomod"],
    ["go", ["test", "-bench", ".", "./..."], "gomod"], ["go", ["test", "-run", "TestX/sub_case", "./pkg"], "gomod"],
    ["go", ["test", "-run=^(TestA|TestB)$", "-skip", "TestSlow.*", "./..."], "gomod"], ["go", ["test", "-run", "TestX.", "./..."], "gomod"],
    ["go", ["test", "-bench=Benchmark[AB]+", "-benchtime", "100x", "-benchmem", "./..."], "gomod"],
    ["go", ["test", "-cpu", "1,2,4", "./..."], "gomod"], ["go", ["test", "-cpu=8", "-count", "3", "-timeout", "30s", "./..."], "gomod"],
    ["go", ["test", "-run", "^TestX?$"], "gomod"], ["go", ["test", "-run", "Test[A-Z]"], "gomod"],
    // libtest reads a test name, before "--" (cargo hands it on) or after it, and --skip's value, as a part of test names.
    ["cargo", ["test", "tests::slow"], "crate"], ["cargo", ["test", "name_filter"], "crate"],
    ["cargo", ["test", "--lib", "tests::slow", "--", "--nocapture"], "crate"], ["cargo", ["test", "--", "name_filter"], "crate"],
    ["cargo", ["test", "--", "--skip", "tests::slow"], "crate"], ["cargo", ["test", "--", "--skip=tests::slow", "tests::fast", "mod_a::b::c"], "crate"],
    // cargo matches name@version against the packages it has resolved, for test, check, build and clippy alike.
    ["cargo", ["test", "-p", "serde@1.0"], "crate"], ["cargo", ["test", "--package=c@0.1.0"], "crate"],
    ["cargo", ["test", "-pc@0.1.0-alpha.1+b2"], "crate"], ["cargo", ["check", "-p", "c@1", "--package", "core"], "crate"],
    ["cargo", ["build", "-p", "demo@1.2.0"], "crate"], ["cargo", ["clippy", "--package=demo@1.2.0"], "crate"],
    // dotnet test hands MSBuild the whole filter as one property; vstest reads spaces and an outer pair of parentheses.
    ["dotnet", ["test", "--filter", "Name=A | Name=B"], "app"], ["dotnet", ["test", "--filter", "(Category=Unit)"], "app"],
    ["dotnet", ["test", "--filter=( Name=A | Name=B ) & Priority=1"], "app"], ["dotnet", ["test", "--filter", "Priority=1&(Name=A|Name=B)"], "app"],
    ["dotnet", ["test", "--filter", "Name = A"], "app"],
    // A script's comma list, each name checked as a word of its own.
    ["node", ["verify.cjs", "--tags=a,b"]], ["python", ["check.py", "--items", "a,b"]], ["pwsh", ["-File", "build.ps1", "-Tags", "a,b"]],
    ["node", ["verify.cjs", "a,b,c_1.2"]], ["node", ["verify.cjs", "cfg,x"]], ["node", ["verify.cjs", "--tags=a,b,c"]],
    // A script's short flags run together, or with a value attached: every ending is checked as a plain word.
    ["python", ["check.py", "-vx"]], ["bash", ["run.sh", "-eu"]], ["node", ["verify.cjs", "-n5"]], ["python", ["check.py", "-vv"]],
    ["sh", ["run.sh", "-ccfg"]], ["node", ["verify.cjs", "-Vx"]],
  ];
  for (const [program, args, cwd] of repeats) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + JSON.stringify(args));
  /** @type {[string, string[], string?][]} */
  const asks = [
    // Patterns belong to go test's -run, -skip and -bench only, with nothing else: no space, backslash, colon, "=", comma
    // or quote, and no leading "-" or "@". -fuzz and -list are no options a remembered check carries.
    ["go", ["test", "-run", "-exec=x", "./..."], "gomod"], ["go", ["test", "-run", "@x", "./..."], "gomod"],
    ["go", ["test", "-run", "Test X", "./..."], "gomod"], ["go", ["test", "-run", "TestX\\d", "./..."], "gomod"],
    ["go", ["test", "-run", "Test:X", "./..."], "gomod"], ["go", ["test", "-run", "TestX/n=1", "./..."], "gomod"],
    ["go", ["test", "-skip", "TestA,TestB", "./..."], "gomod"], ["go", ["test", "-bench", "'.'", "./..."], "gomod"],
    ["go", ["build", "-run", "^TestX$", "./..."], "gomod"], ["go", ["vet", "-run", "TestA|TestB", "./..."], "gomod"],
    ["go", ["test", "-timeout", "^1s$", "./..."], "gomod"], ["go", ["test", "-tags", "a|b", "./..."], "gomod"],
    ["go", ["test", "-fuzz", "FuzzX", "./pkg"], "gomod"], ["go", ["test", "-run", "TestX", "-fuzz=Fuzz.*", "./pkg"], "gomod"],
    ["go", ["test", "-list", ".", "./..."], "gomod"],
    // -cpu's list is numbers and commas, and the comma belongs to -cpu (and -tags) only.
    ["go", ["test", "-cpu", "1,,2", "./..."], "gomod"], ["go", ["test", "-cpu", ",1", "./..."], "gomod"], ["go", ["test", "-cpu", "1,2,", "./..."], "gomod"],
    ["go", ["test", "-cpu", "1;2", "./..."], "gomod"], ["go", ["test", "-cpu", "a,b", "./..."], "gomod"], ["go", ["test", "-count", "1,2", "./..."], "gomod"],
    // One test name before "--", only for cargo test; names joined by "::" alone, never a drive, path, stream or file.
    ["cargo", ["test", "a", "b"], "crate"], ["cargo", ["test", "C::x"], "crate"], ["cargo", ["test", "--", "a::b"], "crate"], ["cargo", ["test", "tests:slow"], "crate"],
    ["cargo", ["test", "tests:::slow"], "crate"], ["cargo", ["test", "::slow"], "crate"], ["cargo", ["test", "tests::"], "crate"],
    ["cargo", ["test", "../x"], "crate"], ["cargo", ["test", "tests/slow"], "crate"], ["cargo", ["test", "@x"], "crate"],
    ["cargo", ["check", "tests::slow"], "crate"], ["cargo", ["build", "slow"], "crate"], ["cargo", ["clippy", "slow"], "crate"],
    ["cargo", ["clippy", "--", "slow"], "crate"], ["cargo", ["test", "--", "--skip", "C::x"], "crate"], ["cargo", ["test", "--", "x:y"], "crate"],
    ["cargo", ["test", "--", "--skip", "a,b"], "crate"], ["cargo", ["test", "--test", "tests::slow"], "crate"],
    // name@version for -p and --package only, the version starting with a digit; no URL, path or older "name:version".
    ["cargo", ["test", "-p", "serde@"], "crate"], ["cargo", ["test", "-p", "@1.0"], "crate"], ["cargo", ["test", "-p", "serde@x"], "crate"],
    ["cargo", ["test", "-p", "serde@1.0@2"], "crate"], ["cargo", ["test", "-p", "serde@1.0/x"], "crate"], ["cargo", ["test", "-p", "serde:1.0"], "crate"],
    ["cargo", ["test", "-p", "https://example.invalid/x#serde@1.0"], "crate"], ["cargo", ["test", "--bin", "c@1.0"], "crate"],
    ["cargo", ["test", "--features", "a@1"], "crate"], ["cargo", ["test", "--exclude", "c@1.0", "--workspace"], "crate"],
    // dotnet's written filter: no space or parenthesis the wrong way round at an end; vstest refuses a leading "!".
    ["dotnet", ["test", "--filter", "!Category=Slow"], "app"], ["dotnet", ["test", "--filter", "!(Name=A)"], "app"],
    ["dotnet", ["test", "--filter", " Name=A"], "app"], ["dotnet", ["test", "--filter", "Name=A "], "app"],
    ["dotnet", ["test", "--filter", ")Name=A("], "app"], ["dotnet", ["test", "--filter", "Name=A | Name:B"], "app"],
    ["dotnet", ["test", "-c", "(Release)"], "app"], ["dotnet", ["test", "-c", "Release X"], "app"],
    // A comma list's every name is plain and stays inside; a colon (a stream, a drive, host:port, a time) still asks.
    ["node", ["verify.cjs", "a,,b"]], ["node", ["verify.cjs", ",a"]], ["node", ["verify.cjs", "a,"]], ["node", ["verify.cjs", "a,.."]],
    ["node", ["verify.cjs", "a,../x"]], ["node", ["verify.cjs", "a,b c"]], ["node", ["verify.cjs", "a,outlink"]], ["node", ["verify.cjs", "--tags=a,outlink"]],
    ["pwsh", ["-File", "build.ps1", "-Tags", "a,outlink"]], ["node", ["verify.cjs", "a;b"]], ["node", ["verify.cjs", "localhost:3000"]],
    ["node", ["verify.cjs", "--host=localhost:3000"]], ["node", ["verify.cjs", "--date=2026-12-19T10:00:00Z"]], ["node", ["verify.cjs", "a,C:x"]],
    // Short flags: letters and digits only after a letter; an ending that leads outside asks, and so does a word that is
    // itself the name of something in the run folder.
    ["node", ["verify.cjs", "-n=5"]], ["node", ["verify.cjs", "-1"]], ["python", ["check.py", "-coutlink"]], ["python", ["check.py", "-voutlink"]],
    ["node", ["verify.cjs", "-v.x"]], ["node", ["verify.cjs", "-vx-y"]], ["node", ["verify.cjs", "-v_x"]], ["node", ["verify.cjs", "-v@x"]],
    ["node", ["verify.cjs", "-vq"]], ["bash", ["run.sh", "-e:u"]], ["node", ["verify.cjs", "-1x"]],
    // A pattern starting with "-", which reads as an option; a comma list that, whole, names a link outside.
    ["go", ["test", "-run", "-v", "./..."], "gomod"], ["node", ["verify.cjs", "x,y"]], ["node", ["verify.cjs", "--tags=x,y"]],
  ];
  for (const [program, args, cwd] of asks) assert.equal(plan(program, args, cwd)?.repeatable, false, program + " " + JSON.stringify(args));
  // A name in a comma list or a short flag's ending that is a saved file is stamped, so editing it asks again.
  for (const args of [["verify.cjs", "cfg,x"], ["verify.cjs", "--tags=x,cfg"], ["verify.cjs", "-vcfg"], ["verify.cjs", "-ccfg"]]) {
    const before = plan("node", args);
    assert.equal(before?.repeatable, true, args.join(" "));
    fs.writeFileSync(path.join(root, "cfg"), "V" + Math.random());
    assert.notEqual(plan("node", args)?.stamp, before?.stamp, args.join(" "));
  }
});

test("A short flag's possible ending or a comma list's part that is a file with unsaved edits asks; a word that names one outright still stops", t => {
  const { context, tools } = fixture(t, { "verify.cjs": "", "build.ps1": "", "cfg": "config", "fg": "text", "api": "text" });
  for (const name of ["node", "pwsh"]) placeholder(tools, name);
  const plan = (/** @type {string} */ dirty, /** @type {string} */ program, /** @type {string[]} */ args) => {
    /** @type {string[]} */
    const said = [];
    const result = commandPlan({ ...context, dirty: (/** @type {string} */ file) => path.basename(file) === dirty }, { program, args }, code => said.push(code));
    return { result, said };
  };
  // A script may read -ccfg as -c with cfg, or as -c, -c, -f and -g; fg is one guess at what it reads, as is each part
  // of a list. Such a guess asks, as 0.9.2 did for all of these, rather than stopping the command.
  /** @type {[string, string, string[]][]} */
  const guesses = [
    ["fg", "node", ["verify.cjs", "-ccfg"]], ["cfg", "node", ["verify.cjs", "-vcfg"]], ["api", "node", ["verify.cjs", "--tags=web,api"]],
    ["api", "node", ["verify.cjs", "web,api"]], ["api", "pwsh", ["-File", "build.ps1", "-Tags", "web,api"]],
  ];
  for (const [dirty, program, args] of guesses) {
    const { result, said } = plan(dirty, program, args);
    assert.ok(result, program + " " + args.join(" "));
    assert.equal(result.repeatable, false, program + " " + args.join(" "));
    assert.deepEqual(said, []);
    assert.equal(plan(dirty, program, args).result?.stamp, result.stamp, "the approval card's plan still matches at the start");
    assert.equal(plan("", program, args).result?.repeatable, true, "saved, it may repeat");
  }
  // A word, or a flag's value, that names the unsaved file outright stops the command, as before.
  for (const [dirty, args] of [["fg", ["verify.cjs", "fg"]], ["api", ["verify.cjs", "--config=api"]], ["cfg", ["verify.cjs", "-c", "cfg"]]]) {
    const { result, said } = plan(dirty, "node", args);
    assert.equal(result, null, args.join(" "));
    assert.deepEqual(said, ["unsaved"]);
  }
});

test("Run keeps stamping later pytest targets and their conftest after a target outside the working folder", t => {
  const { root, tools, context } = fixture(t, { "pytest.ini": "", "tests/test_a.py": "" });
  placeholder(tools, "python");
  fs.writeFileSync(path.join(tools, "x.py"), "");
  fs.symlinkSync(tools, path.join(root, "linked"), "junction");
  for (const first of ["../outside.py", "linked/x.py"]) {
    const plan = () => commandPlan(context, { program: "python", args: ["-m", "pytest", first, "tests/test_a.py::test_x"] });
    for (const name of ["tests/conftest.py", "tests/test_a.py"]) {
      for (const value of ["first", "other"]) {
        const before = plan();
        assert.equal(before?.repeatable, false, first);
        fs.writeFileSync(path.join(root, name), value);
        assert.notEqual(plan()?.stamp, before.stamp, first + " then " + name);
      }
    }
  }
});

test("Run follows manifest links for stamps and disables repeats for outside targets", t => {
  const { root, tools, context } = fixture(t, { "package.json": "{}", "check.js": "" });
  placeholder(tools, "node");
  // Simulate the link dirent even where Windows denies creating file symlinks.
  const open = fs.opendirSync, real = fs.realpathSync.native;
  t.mock.method(fs, "opendirSync", (/** @type {string} */ dir) => {
    const entries = open(dir);
    return {
      readSync() {
        const item = entries.readSync();
        return item?.name === "package.json" ? { name: item.name, isFile: () => false, isSymbolicLink: () => true } : item;
      },
      closeSync: () => entries.closeSync(),
    };
  });
  const plan = () => commandPlan(context, { program: "node", args: ["check.js"] });
  const before = plan();
  assert.ok(before?.repeatable);
  const file = path.join(root, "package.json");
  fs.writeFileSync(file, "changed");
  assert.notEqual(plan()?.stamp, before.stamp);
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => p === file ? path.join(tools, "external") : real(p));
  assert.equal(plan()?.repeatable, false);
});

test("Run excludes external scripts reached through junctions and tool homes that lead back inside", t => {
  const { root, tools, context } = fixture(t, { "package.json": "{}" });
  placeholder(tools, "node");
  fs.writeFileSync(path.join(tools, "check.js"), "");
  fs.symlinkSync(tools, path.join(root, "linked"), "junction");
  context.env.CARGO_HOME = path.join(tools, "alias");
  fs.symlinkSync(root, context.env.CARGO_HOME, "junction");
  const plan = commandPlan(context, { program: "node", args: ["linked/check.js"] });
  assert.equal(plan?.repeatable, false);
  assert.equal(plan.env.CARGO_HOME, undefined);
  // A home not made yet is kept, judged by where its nearest existing folder really is.
  context.env.CARGO_HOME = path.join(tools, "not made", "cargo");
  context.env.GOPATH = path.join(tools, "alias", "not made");
  const later = commandPlan(context, { program: "node", args: ["linked/check.js"] });
  assert.equal(later?.env.CARGO_HOME, context.env.CARGO_HOME);
  assert.equal(later.env.GOPATH, undefined);
});

test("Run checks the refused program name after following an alias", t => {
  const { tools, context } = fixture(t);
  const alias = placeholder(tools, "alias"), target = placeholder(tools, "sudo");
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => p === alias ? target : real(p));
  /** @type {string[]} */
  const reasons = [];
  assert.equal(commandPlan(context, { program: "alias", args: [] }, reason => reasons.push(reason)), null);
  assert.deepEqual(reasons, ["unsupported"]);
});

test("A trusted program by name is found on the trusted search path only, never in a project or through a link into one", t => {
  const { trustedProgram } = require("../src/command-runner.js");
  const root = folder(t, "solder-trusted-root-"), tools = folder(t, "solder-trusted-tools-"), other = folder(t, "solder-trusted-other-");
  placeholder(root, "tool");
  const outside = placeholder(tools, "tool");
  assert.equal(trustedProgram("tool", [root], envWith(".", root, tools)), outside);
  assert.equal(trustedProgram("tool", [root], envWith(".", root)), "");
  assert.equal(trustedProgram("tool", [root, tools], envWith(tools)), "", "a further project's folder is a project too");
  // A search path folder that is a link into the project leads back inside.
  fs.symlinkSync(root, path.join(other, "linked"), "junction");
  assert.equal(trustedProgram("tool", [root], envWith(path.join(other, "linked"))), "");
  for (const name of ["", "../tool", "con", "cmd", "a b"]) assert.equal(trustedProgram(name, [root], envWith(tools)), "", name);
  // A refused program by any spelling Windows starts it by, or reached through an alias.
  placeholder(tools, "cmd");
  if (win) for (const name of ["CMD", "cmd.exe", "Cmd.EXE"]) assert.equal(trustedProgram(name, [root], envWith(tools)), "", name);
  const alias = placeholder(tools, "alias"), target = placeholder(tools, "sudo"), real = fs.realpathSync.native;
  assert.equal(trustedProgram("alias", [root], envWith(tools)), alias);
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => p === alias ? target : real(p));
  assert.equal(trustedProgram("alias", [root], envWith(tools)), "");
});

test("Output that isn't UTF-8 keeps its last bytes as a replacement mark and is flagged; split UTF-8 is not", local, async t => {
  const run = printer(t);
  // A legacy tool's "café" with no line end: the last byte starts a sequence that never ends.
  assert.deepEqual(await run(/** @type {any} */ (Buffer.from("caf\xe9", "latin1")), 0), { code: 0, issue: "", excerpt: "caf\ufffd", clipped: false, lossy: true });
  assert.deepEqual(await run(/** @type {any} */ (Buffer.from("a\xe9b\n", "latin1")), 1), { code: 1, issue: "", excerpt: "a\ufffdb", clipped: false, lossy: true });
  // A replacement mark the program wrote itself is text, not a loss.
  assert.deepEqual(await run("already \ufffd here\n", 0), { code: 0, issue: "", excerpt: "already \ufffd here", clipped: false });
  const { context } = fixture(t, { "split.cjs": 'process.stdout.write(Buffer.from([0x63, 0xc3]));\n'
    + 'setTimeout(() => process.stderr.write("e\\n"), 30);\nsetTimeout(() => process.stdout.write(Buffer.from([0xa9, 0x0a])), 60);' });
  const plan = commandPlan(context, { program: "node", args: ["split.cjs"] });
  assert.ok(plan);
  assert.deepEqual(await executeCommand(plan, new AbortController().signal), { code: 0, issue: "", excerpt: "ce\n\u00e9", clipped: false });
});

test("Output at the 2 MiB limit decodes whole, and past it stops without a mark for the cut", local, async t => {
  const run = printer(t);
  const limit = 2 * 1024 * 1024;
  const whole = await run("a".repeat(limit - 2) + "\u00e9", 0);
  assert.deepEqual([whole.code, whole.issue, whole.lossy, whole.excerpt.endsWith("a\u00e9")], [0, "", undefined, true]);
  const over = await run("a".repeat(limit - 1) + "\u00e9", 0);
  assert.deepEqual([over.issue, over.lossy, over.excerpt.includes("\ufffd")], ["limit", undefined, false]);
});

test("Run still stamps the manifests of a command that can't repeat, so the approval card's plan must still match at the start", t => {
  const { root, tools, context } = fixture(t, { "package.json": "{}", "crate/Cargo.toml": "" });
  placeholder(tools, "node");
  placeholder(tools, "cargo");
  fs.writeFileSync(path.join(tools, "check.js"), "");
  fs.symlinkSync(tools, path.join(root, "linked"), "junction");
  // A named script whose real path leaves the working folder: never repeatable, yet its package.json still counts.
  const node = () => commandPlan(context, { program: "node", args: ["linked/check.js"] });
  const before = node();
  assert.equal(before?.repeatable, false);
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  assert.notEqual(node()?.stamp, before.stamp);
  // A Cargo configuration that is a dangling link makes cargo unrepeatable, and the build script beside it still counts.
  const cargo = () => commandPlan(context, { program: "cargo", args: ["test"], cwd: "crate" });
  fs.mkdirSync(path.join(root, "crate", ".cargo"));
  fs.symlinkSync(path.join(tools, "gone"), path.join(root, "crate", ".cargo", "config.toml"), "junction");
  const first = cargo();
  assert.equal(first?.repeatable, false);
  fs.writeFileSync(path.join(root, "crate", "Cargo.toml"), "[package]\n");
  assert.notEqual(cargo()?.stamp, first.stamp);
});

test("Hardening: a PowerShell, bash or sh word the tool reads as a pattern asks, as it could lead to another file than the one stamped", t => {
  const { tools, context } = fixture(t, {
    "a[1].ps1": "", "build.ps1": "", "run[1].sh": "", "run.sh": "", "verify.cjs": "", "check.py": "", "data.txt": "", "data[1].txt": "",
    "q'1'.txt": "", "b{1}.txt": "", "p(1).txt": "", "~x.txt": "", "s~1.txt": "", "d`x.txt": "",
  });
  for (const name of ["powershell", "pwsh", "bash", "sh", "node", "python"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // PowerShell reads -File's path as a wildcard pattern, and a script may hand its arguments to -Path, which does too:
  // with a1.ps1 written beside it, `-File a[1].ps1` runs a1.ps1. Git Bash's runtime expands wildcards, braces and
  // quotes in its own arguments, and a "~" at the start: `run[1].sh` runs run1.sh and `q'1'.txt` reads q1.txt.
  /** @type {[string, string[]][]} */
  const asks = [
    ["powershell", ["-NoProfile", "-File", "a[1].ps1"]], ["pwsh", ["-File", "build.ps1", "-Path", "data[1].txt"]],
    ["pwsh", ["-File", "build.ps1", "-Path=data[1].txt"]], ["bash", ["run[1].sh"]], ["sh", ["run[1].sh"]], ["bash", ["run.sh", "data[1].txt"]],
    ["sh", ["run.sh", "q'1'.txt"]], ["bash", ["run.sh", "b{1}.txt"]], ["bash", ["run.sh", "~x.txt"]],
    ["bash", ["run.sh", "--input=b{1}.txt"]], ["sh", ["run.sh", "--input=data[1].txt"]],
  ];
  for (const [program, args] of asks) {
    const found = plan(program, args);
    assert.ok(found, program + " " + args.join(" "));
    assert.equal(found.repeatable, false, program + " " + args.join(" "));
  }
  // Node.js and Python hand a script its words as they are, and PowerShell's wildcards are only "*", "?" and brackets.
  // A "~" after the start, and a backtick, mean nothing to Git Bash's runtime. (A PowerShell word with a backtick asks:
  // PowerShell drops one before a backtick or a bracket, and no saved name needs one.)
  /** @type {[string, string[]][]} */
  const repeats = [
    ["node", ["verify.cjs", "data[1].txt"]], ["python", ["check.py", "b{1}.txt"]], ["bash", ["run.sh", "data.txt"]],
    ["pwsh", ["-File", "build.ps1", "-Path", "p(1).txt"]], ["powershell", ["-File", "build.ps1", "-Name", "q'1'.txt"]],
    ["bash", ["run.sh", "s~1.txt"]], ["sh", ["run.sh", "d`x.txt"]],
  ];
  for (const [program, args] of repeats) assert.equal(plan(program, args)?.repeatable, true, program + " " + args.join(" "));
});

test("Hardening: a bash or sh word that goes up a \"..\" after a junction, or a name that is no real folder, asks, as Git Bash follows a link before it goes up", t => {
  const { root, tools, context } = fixture(t, {
    "run.sh": "", "run2.sh": "", "data.txt": "", "read.cjs": "", "read.py": "", "read.ps1": "", "sub/keep.txt": "", "sub/run3.sh": "",
  });
  for (const name of ["bash", "sh", "node", "python", "powershell"]) placeholder(tools, name);
  // A junction inside that leads to a folder outside, beside which lie a data.txt and a run2.sh that nothing stamps.
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(path.join(out, "deep"), { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  for (const name of ["data.txt", "run2.sh"]) fs.writeFileSync(path.join(out, name), "outside");
  fs.symlinkSync(path.join(out, "deep"), path.join(root, "link"), "junction");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  // Solder reads link/../data.txt by name, as the data.txt in the working folder, and stamps that one. Git Bash follows
  // the junction first and then goes up, so it runs or reads the file beside the junction's target. A junction deeper
  // down counts as much, and so does a name that isn't a folder, or isn't there: Git Bash may still find one by it, a
  // Windows shortcut or a program with ".exe" added.
  fs.symlinkSync(path.join(out, "deep"), path.join(root, "sub", "inner"), "junction");
  /** @type {[string, string[], string?][]} */
  const asks = [
    ["bash", ["link/../run2.sh"]], ["sh", ["run.sh", "link/../data.txt"]], ["bash", ["run.sh", "--input=link/../data.txt"]],
    ["bash", ["run.sh", "link\\..\\data.txt"]], ["bash", ["run.sh", "sub/inner/../../data.txt"]], ["sh", ["./link/../run.sh"]],
    ["bash", ["../link/../run.sh"], "sub"], ["bash", ["run.sh", "missing/../data.txt"]], ["bash", ["run.sh", "run2.sh/../data.txt"]],
    ["bash", ["run.sh", "sub/../link/../data.txt"]],
  ];
  for (const [program, args, cwd] of asks) {
    const found = plan(program, args, cwd);
    assert.ok(found, program + " " + args.join(" "));
    assert.equal(found.repeatable, false, program + " " + args.join(" "));
  }
  // Node.js, Python and PowerShell read such a path by name, as Solder does. A ".." that starts the word goes up from
  // the run folder, whose folders are real, and a "." names no folder. A real folder before the ".." leads Git Bash
  // where Solder's name does, in either case and with either slash.
  /** @type {[string, string[], string?][]} */
  const repeats = [
    ["node", ["read.cjs", "link/../data.txt"]], ["python", ["read.py", "link/../data.txt"]],
    ["powershell", ["-File", "read.ps1", "-Path", "link/../data.txt"]], ["bash", ["../run.sh", "../data.txt"], "sub"],
    ["sh", ["./run.sh", "./data.txt"]], ["bash", ["run3.sh", "./../data.txt"], "sub"], ["bash", ["run.sh", "sub/../data.txt"]],
    ["sh", ["./sub/../run.sh"]], ["bash", ["../sub/../run.sh"], "sub"], ["sh", ["sub/../run.sh"]], ["bash", ["run.sh", "SUB\\..\\data.txt"]],
    ["bash", ["run.sh", "--input=sub/./../data.txt"]],
  ];
  for (const [program, args, cwd] of repeats) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + args.join(" "));
  // The folders are looked at each time the command is planned, the last time just before it starts: a folder that
  // becomes a junction asks again.
  const before = plan("sh", ["sub/../run.sh"]);
  fs.rmSync(path.join(root, "sub"), { recursive: true });
  fs.symlinkSync(path.join(out, "deep"), path.join(root, "sub"), "junction");
  const after = plan("sh", ["sub/../run.sh"]);
  assert.ok(after);
  assert.equal(after.repeatable, false);
  assert.notEqual(after.stamp, before?.stamp);
});

test("Hardening: a program Windows could start by its name from the run folder, once added, asks again; one rebuilt in place doesn't", t => {
  const { root, tools, context } = fixture(t, {
    "package.json": JSON.stringify({ scripts: { test: "node verify.cjs" } }), "verify.cjs": "", "check.py": "", "app/App.csproj": "",
    "sub/keep.txt": "", "tool.exe": "v1", "build.cmd": "@echo v1",
  });
  for (const name of ["node", "python", "dotnet"]) placeholder(tools, name);
  // npm's launcher beside its Node.js, as the npm test above has it.
  const home = folder(t, "run node home ");
  if (win) {
    placeholder(home, "node");
    fs.mkdirSync(path.join(home, "node_modules", "npm", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, "npm.cmd"), "");
    fs.writeFileSync(path.join(home, "node_modules", "npm", "bin", "npm-cli.js"), "");
  } else fs.writeFileSync(path.join(home, "npm"), "#!/usr/bin/env node\n", { mode: 0o755 });
  const env = envWith(tools, home);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan({ ...context, env }, { program, args, cwd });
  // cmd.exe tries PATHEXT's endings in its current folder before the search path: npm hands it the script line in the
  // run folder, MSBuild's Exec in the project's folder, and any script may start a program by name through it. Windows
  // and Node.js try .exe and .com there too. A node.cmd or git.cmd written there would run instead of node or git.
  /** @type {[string, string[], string, string][]} */
  const commands = [
    ["npm", ["test"], "", ""], ["node", ["verify.cjs"], "", ""], ["python", ["check.py"], "", ""],
    ["dotnet", ["build", "app/App.csproj"], "", "app"], ["dotnet", ["build"], "app", "app"], ["dotnet", ["test"], "app", "app"],
  ];
  for (const [program, args, cwd, where] of commands) {
    for (const name of ["node.cmd", "git.CMD", "Node.bat", "python.com", "git.exe"]) {
      const before = plan(program, args, cwd);
      assert.equal(before?.repeatable, true, program + " " + args.join(" "));
      const file = path.join(root, where, name);
      fs.writeFileSync(file, "@echo other");
      const after = plan(program, args, cwd);
      assert.equal(after?.repeatable, true, program + " " + args.join(" ") + ": " + path.join(where, name));
      assert.equal(after.key, before.key);
      assert.notEqual(after.stamp, before.stamp, program + " " + args.join(" ") + ": " + path.join(where, name));
      fs.rmSync(file);
      assert.equal(plan(program, args, cwd)?.stamp, before.stamp, "and back again");
    }
  }
  // A program already there keeps its name when it's rebuilt or edited in place, as a build's own output is each time:
  // what it does is the project's code, as an imported file's is. One in a subfolder, or with an ending cmd.exe doesn't
  // try, counts no more than any other file there. A command that can't be remembered isn't scanned: these names only
  // matter to a repeat.
  const node = plan("node", ["verify.cjs"]), once = plan("node", ["-e", "1"]);
  assert.equal(once?.repeatable, false);
  fs.writeFileSync(path.join(root, "tool.exe"), "v2");
  fs.writeFileSync(path.join(root, "build.cmd"), "@echo v2");
  for (const name of ["sub/node.cmd", "node.ps1", "node.js", "git.cmd.txt"]) fs.writeFileSync(path.join(root, name), "");
  assert.equal(plan("node", ["verify.cjs"])?.stamp, node?.stamp);
  assert.equal(plan("node", ["-e", "1"])?.stamp, once.stamp);
  fs.writeFileSync(path.join(root, "node.cmd"), "");
  assert.equal(plan("node", ["-e", "1"])?.stamp, once.stamp);
  assert.notEqual(plan("node", ["verify.cjs"])?.stamp, node?.stamp);
});

test("Hardening: the .props and .targets MSBuild imports from a project's obj folder are stamped, in the run folder and a named project's folder", t => {
  const { root, tools, context } = fixture(t, {
    "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />", "obj/App.csproj.nuget.g.targets": "<Project />",
    "obj/project.assets.json": "{}", "obj/Debug/App.AssemblyInfo.cs": "", "sub/Lib.csproj": "", "sln/App.sln": "",
  });
  placeholder(tools, "dotnet");
  const plan = (/** @type {string[]} */ args, cwd = "") => commandPlan(context, { program: "dotnet", args, cwd });
  // MSBuild imports every obj\<project file>.*.props and .targets for every SDK project: a target written there runs
  // under a remembered build.
  /** @type {[string[], string, string][]} */
  const cases = [
    [["build"], "", "obj/App.csproj.marker.targets"], [["build", "--no-restore"], "", "obj/App.csproj.marker.props"],
    [["test"], "", "obj/App.csproj.nuget.g.targets"], [["build", "sub/Lib.csproj"], "", "sub/obj/Lib.csproj.marker.targets"],
    [["test"], "sub", "sub/obj/Lib.csproj.marker.props"],
  ];
  for (const [args, cwd, name] of cases) {
    for (const text of ["<Project><Target Name=\"X\" BeforeTargets=\"Build\" /></Project>", "<Project />\n"]) {
      const before = plan(args, cwd);
      assert.equal(before?.repeatable, true, args.join(" "));
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), text);
      const after = plan(args, cwd);
      assert.equal(after?.repeatable, true, args.join(" "));
      assert.notEqual(after?.stamp, before.stamp, args.join(" ") + ": " + name);
    }
  }
  // NuGet's own files, written again as they were by a restore that changed nothing, keep the stamp. What else obj
  // holds, the restore's results and the build's output, is no import and isn't stamped.
  const before = plan(["build"]);
  fs.writeFileSync(path.join(root, "obj", "App.csproj.nuget.g.props"), "<Project />");
  for (const name of ["obj/project.assets.json", "obj/Debug/App.AssemblyInfo.cs", "obj/Debug/x.targets", "obj/App.csproj.nuget.dgspec.json"]) {
    fs.writeFileSync(path.join(root, name), "changed");
  }
  assert.equal(plan(["build"])?.stamp, before?.stamp);
  // A project's obj folder that is a link out of the working folder can't repeat.
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "Lib.csproj.x.props"), "<Project />");
  fs.rmSync(path.join(root, "sub", "obj"), { recursive: true });
  fs.symlinkSync(out, path.join(root, "sub", "obj"), "junction");
  assert.equal(plan(["build", "sub/Lib.csproj"])?.repeatable, false);
});

test("Hardening: a module Python could import in place of another, once added where Python looks first, asks again; the project's own modules may change", t => {
  const { root, tools, context } = fixture(t, {
    "script.py": "import json", "app.py": "", "tests/test_a.py": "", "tests/helpers.py": "", "sub/tool.py": "", "pkg/__init__.py": "",
    "data/keep.txt": "",
  });
  for (const name of ["python", "py", "pytest"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  // `python -m` puts the run folder first on Python's path, before the standard library and what's installed, and a
  // script its own folder; pytest adds each test file's folder, or the first above it without __init__.py. A source,
  // bytecode or extension file, or a package folder, added there runs in place of the module it's named after,
  // unittest and pytest themselves included.
  /** @type {[string, string[], string, string[]][]} */
  const cases = [
    ["python", ["-m", "unittest", "tests/test_a.py"], "", ["unittest.py", "argparse.py", "unittest/__init__.py"]],
    ["python", ["-m", "pytest", "tests/test_a.py", "-q"], "", ["pytest.py", "pluggy/__init__.py", "tests/difflib.py", "tests/__init__.py"]],
    ["pytest", ["tests/test_a.py"], "", ["tests/json.py", "_pytest/__init__.pyc", "iniconfig.pyd"]],
    ["python", ["script.py"], "", ["json.py", "json.pyw", "json/__init__.py", "json.pyc", "json.cp314-win_amd64.pyd"]],
    ["py", ["sub/tool.py"], "", ["sub/json.py"]], ["python", ["tool.py"], "sub", ["sub/json/__init__.py"]],
  ];
  for (const [program, args, cwd, added] of cases) {
    for (const name of added) {
      const before = plan(program, args, cwd);
      assert.equal(before?.repeatable, true, program + " " + args.join(" "));
      const file = path.join(root, name), made = !fs.existsSync(path.dirname(file));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      const after = plan(program, args, cwd);
      assert.equal(after?.key, before.key);
      assert.equal(after?.repeatable, true);
      assert.notEqual(after?.stamp, before.stamp, program + " " + args.join(" ") + ": " + name);
      fs.rmSync(made ? path.dirname(file) : file, { recursive: true });
      assert.equal(plan(program, args, cwd)?.stamp, before.stamp, "and back again");
    }
  }
  // Changing a module that is already there changes the project's code, which a remembered check lets the model fix:
  // the stamp stays. So it does for a folder Python reads only as a namespace (no __init__) and anything Python
  // imports nothing from, such as a file with another ending. unittest adds no test file's folder.
  const script = plan("python", ["script.py"]), unit = plan("python", ["-m", "unittest", "tests/test_a.py"]);
  for (const [name, text] of [["app.py", "x = 2"], ["pkg/__init__.py", "x = 2"], ["tests/helpers.py", "x = 2"], ["json2/x.py", ""],
    ["JSON.txt", ""], ["data/new.py", ""], ["notes.md", ""], ["tests/json.py", ""]]) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  assert.equal(plan("python", ["script.py"])?.stamp, script?.stamp);
  assert.equal(plan("python", ["-m", "unittest", "tests/test_a.py"])?.stamp, unit?.stamp);
});

test("Hardening: each protection a weakened copy of the planner kept passing the tests with still holds", t => {
  const { root, tools, context } = fixture(t, {
    "gomod/go.mod": "module example.invalid/m\n", "gomod/go.work": "go 1.22\n", "gomod/pkg/a.go": "", "crate/Cargo.toml": "", "app/App.csproj": "",
    "verify.cjs": "", "check.py": "", "script.ps1": "", "tests/test_a.py": "", "tox.ini": "[pytest]\n",
  });
  for (const name of ["go", "cargo", "dotnet", "node", "python", "powershell"]) placeholder(tools, name);
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  // A junction with a one-letter name, leading outside: the last ending of a short-flag word.
  fs.symlinkSync(out, path.join(root, "j"), "junction");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  const long = "ab::" + "b".repeat(300);
  /** @type {[string, string[], string, string][]} */
  const asks = [
    // N5: go's patterns hold none of "{ } ~ #". N7: -cpu's list is -cpu's alone, not -p's or -parallel's.
    ["go", ["test", "-run", "a{1}", "./pkg"], "gomod", "N5"], ["go", ["test", "-run", "a~b", "./pkg"], "gomod", "N5"],
    ["go", ["test", "-skip", "a#b", "./pkg"], "gomod", "N5"], ["go", ["test", "-p", "1,2", "./pkg"], "gomod", "N7"],
    ["go", ["test", "-parallel", "1,2", "./pkg"], "gomod", "N7"],
    // N12: a test name is 256 characters at most, before "--" and after it. N13: only --skip takes a test name.
    ["cargo", ["test", long], "crate", "N12"], ["cargo", ["test", "--", long], "crate", "N12"],
    ["cargo", ["test", "--", "--color", "ab::c"], "crate", "N13"], ["cargo", ["test", "--", "--format=ab::c"], "crate", "N13"],
    ["cargo", ["test", "--", "--test-threads", "ab::c"], "crate", "N13"],
    // N14: name@version names a package, never a path or a URL. P18: --config takes a file. P30: cargo build's "--".
    ["cargo", ["build", "-p", "x/y@1.0"], "crate", "N14"], ["cargo", ["test", "--package", "pkg:core@1.0"], "crate", "N14"],
    ["cargo", ["test", "--config", "x"], "crate", "P18"], ["cargo", ["build", "--", "-v"], "crate", "P30"],
    // N16, N17, N18: a filter as written holds no "%", which MSBuild unescapes, no "$", and no quote, which would end
    // vstest's. P20: -s names a settings file. P30: dotnet's "--" hands the rest to the test settings.
    ["dotnet", ["test", "--filter", "Name=%41"], "app", "N16"], ["dotnet", ["test", "--filter", "Name=$(X)"], "app", "N17"],
    ["dotnet", ["test", "--filter", "Name=\"A B\" C"], "app", "N18"], ["dotnet", ["build", "-s", "x"], "app", "P20"],
    ["dotnet", ["test", "-s", "x"], "app", "P20"], ["dotnet", ["test", "--", "-c", "Release"], "app", "P30"],
    // P30: go's "--".
    ["go", ["test", "--", "./pkg"], "gomod", "P30"],
    // N26: every ending of a short-flag word is checked, the last one-letter one too.
    ["node", ["verify.cjs", "-xj"], "", "N26"], ["python", ["check.py", "-vj"], "", "N26"],
    // P17: pytest's -p loads a plugin, by itself or before a test file it would take as its value.
    ["python", ["-m", "pytest", "tests/test_a.py", "-p"], "", "P17"], ["python", ["-m", "pytest", "-p", "tests/test_a.py"], "", "P17"],
    // P24: no PowerShell option but -NoProfile, -NoLogo and -NonInteractive comes before -File.
    ["powershell", ["-ExecutionPolicy", "Bypass", "-File", "script.ps1"], "", "P24"],
  ];
  for (const [program, args, cwd, id] of asks) {
    const found = plan(program, args, cwd);
    assert.ok(found, id + ": " + program + " " + args.join(" "));
    assert.equal(found.repeatable, false, id + ": " + program + " " + args.join(" "));
  }
  // The nearest shapes still repeat, so each of those asks for the reason given.
  /** @type {[string, string[], string][]} */
  const repeats = [
    ["go", ["test", "-run", "a1", "./pkg"], "gomod"], ["go", ["test", "-p", "2", "-parallel", "4", "./pkg"], "gomod"],
    ["cargo", ["test", "ab::" + "b".repeat(200)], "crate"], ["cargo", ["test", "--", "--color", "always", "--skip", "ab::c"], "crate"],
    ["cargo", ["build", "-p", "core@1.0"], "crate"], ["cargo", ["test", "--jobs", "2"], "crate"], ["cargo", ["build"], "crate"],
    ["dotnet", ["test", "--filter", "Name=A1"], "app"], ["dotnet", ["build", "-c", "Release"], "app"], ["go", ["test", "./pkg"], "gomod"],
    ["node", ["verify.cjs", "-xk"]], ["python", ["-m", "pytest", "tests/test_a.py", "-q"]], ["powershell", ["-NoProfile", "-File", "script.ps1"]],
  ];
  for (const [program, args, cwd] of repeats) assert.equal(plan(program, args, cwd)?.repeatable, true, program + " " + args.join(" "));
  // P11: go.work, beside go.mod, decides which modules build. P13: tox.ini at the top, above the test file's folder,
  // holds pytest's settings.
  for (const [program, args, cwd, name] of /** @type {[string, string[], string, string][]} */ ([
    ["go", ["test", "./pkg"], "gomod", "gomod/go.work"], ["python", ["-m", "pytest", "tests/test_a.py"], "", "tox.ini"],
  ])) {
    const before = plan(program, args, cwd);
    assert.equal(before?.repeatable, true, name);
    fs.appendFileSync(path.join(root, name), "\n# changed\n");
    assert.notEqual(plan(program, args, cwd)?.stamp, before.stamp, name);
  }
});

test("Hardening: an obj import whose name Solder doesn't take as written makes a dotnet command ask, as MSBuild still imports it", t => {
  const { root, tools, context } = fixture(t, { "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />" });
  placeholder(tools, "dotnet");
  const plan = () => commandPlan(context, { program: "dotnet", args: ["build"] });
  assert.equal(plan()?.repeatable, true);
  // MSBuild's obj\App.csproj.*.targets matches a name with an unseen character in it, which Solder never stamps.
  for (const name of ["App.csproj.\u200bx.targets", "App.csproj.\u00a0x.props"]) {
    const file = path.join(root, "obj", name);
    fs.writeFileSync(file, "<Project />");
    assert.equal(plan()?.repeatable, false, JSON.stringify(name));
    fs.rmSync(file);
  }
  assert.equal(plan()?.repeatable, true);
});

test("Hardening: a file in obj that another program holds open makes a dotnet command ask; it never stops one", { skip: !win && "Needs Windows' file locks" }, async t => {
  const { root, tools, context } = fixture(t, { "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />", "obj/Unrelated.targets": "<Project />" });
  placeholder(tools, "dotnet");
  const plan = (/** @type {string[]} */ args) => commandPlan(context, { program: "dotnet", args });
  assert.equal(plan(["build"])?.repeatable, true);
  // Held with no sharing by another process, as an editor or a virus scanner may: Solder can't hash it.
  const file = path.join(root, "obj", "Unrelated.targets");
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const holder = require("node:child_process").spawn(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "$f = [IO.File]::Open($env:SOLDER_LOCKED, 'Open', 'Read', 'None'); 'locked'; [void][Console]::In.ReadLine(); $f.Close()"],
  { env: { ...process.env, SOLDER_LOCKED: file }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise(resolve => holder.on("exit", resolve));
  // Let go of the file here, whatever happens: the fixture's own clean-up can't remove a folder with it held. Its pipes
  // are closed too, so nothing the holder left running keeps this file's tests from ending.
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.on("data", (/** @type {Buffer} */ data) => String(data).includes("locked") && resolve(undefined));
      holder.on("exit", () => reject(new Error("PowerShell ended before it held the file")));
    });
    // Where a read still succeeds while it's held, as on GitHub's Windows runners, there's nothing to test.
    try {
      fs.readFileSync(file);
      return t.skip("another process's open with no sharing doesn't stop a read here");
    } catch (error) {
      if (/** @type {any} */ (error).code !== "EBUSY") throw error;
    }
    for (const args of [["build"], ["build", "App.csproj"], ["test"], ["--version"], ["restore"]]) {
      const locked = plan(args);
      assert.ok(locked, args.join(" "));
      assert.equal(locked.repeatable, false, args.join(" "));
    }
    holder.stdin.end();
    await exited;
  } finally {
    holder.kill();
    await exited;
    holder.stdin.destroy();
    holder.stdout.destroy();
  }
  assert.equal(plan(["build"])?.repeatable, true);
});

test("Hardening: a read that fails in a scan of names or obj makes the command ask, at each step; one that can't be remembered isn't scanned", t => {
  const { root, tools, context } = fixture(t, {
    "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />", "obj/Unrelated.targets": "<Project />", "check.py": "", "pkg/__init__.py": "",
    "run.sh": "",
  });
  for (const name of ["dotnet", "python", "bash"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  const obj = path.join(root, "obj"), target = path.join(obj, "Unrelated.targets");
  const open = fs.opendirSync, real = fs.realpathSync.native, read = fs.readFileSync;
  const denied = () => Object.assign(new Error("denied"), { code: "EACCES" });
  let hits = 0;
  /** opendirSync on `dir`, with `step` of the listing ("open", "read" or "close") failing. @param {string} dir @param {string} step */
  const listing = (dir, step) => t.mock.method(fs, "opendirSync", (/** @type {string} */ at, /** @type {any[]} */ ...rest) => {
    if (at !== dir) return open(at, ...rest);
    hits++;
    if (step === "open") throw denied();
    const entries = open(at, ...rest);
    return {
      readSync: () => { if (step === "read") throw denied(); return entries.readSync(); },
      closeSync: () => { entries.closeSync(); if (step === "close") throw denied(); },
    };
  });
  /** @type {[string, () => void, [string, string[]][]][]} */
  const faults = [
    ["opening obj", () => listing(obj, "open"), [["dotnet", ["build"]], ["dotnet", ["test", "App.csproj"]]]],
    ["reading obj", () => listing(obj, "read"), [["dotnet", ["build"]]]],
    ["closing obj", () => listing(obj, "close"), [["dotnet", ["build"]]]],
    ["the real path of a file in obj", () => t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => {
      if (p === target) { hits++; throw denied(); }
      return real(p);
    }), [["dotnet", ["build"]]]],
    ["reading a file in obj", () => t.mock.method(fs, "readFileSync", (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
      if (p === target) { hits++; throw Object.assign(new Error("busy"), { code: "EBUSY" }); }
      return read(p, ...rest);
    }), [["dotnet", ["build"]]]],
    // The manifest walk of node, npm, cargo, go, dotnet, pytest and unittest reads the run folder first, and stops a
    // command it can't read, as it did before. A script's run folder is read only for names.
    ["opening the run folder", () => listing(root, "open"), [["python", ["check.py"]], ["bash", ["run.sh"]]]],
    ["reading the run folder", () => listing(root, "read"), [["python", ["check.py"]], ["bash", ["run.sh"]]]],
    ["closing the run folder", () => listing(root, "close"), [["python", ["check.py"]], ["bash", ["run.sh"]]]],
  ];
  for (const [step, inject, commands] of faults) {
    for (const [program, args] of commands) assert.equal(plan(program, args)?.repeatable, true, program + " " + args.join(" "));
    inject();
    for (const [program, args] of commands) {
      hits = 0;
      const failed = plan(program, args);
      assert.ok(failed, step + ": " + program + " " + args.join(" "));
      assert.equal(failed.repeatable, false, step + ": " + program + " " + args.join(" "));
      assert.ok(hits > 0, step + " was reached");
    }
    // A command that asks anyway gets its card as before, and the scan never runs for it.
    for (const [program, args] of [["dotnet", ["--version"]], ["dotnet", ["restore"]], ["dotnet", ["build", "-p:X=Y"]], ["python", ["-c", "1"]], ["bash", ["-c", "true"]]]) {
      if (step.includes("run folder") && program === "dotnet") continue;
      hits = 0;
      const once = plan(program, args);
      assert.equal(once?.repeatable, false, step + ": " + program + " " + args.join(" "));
      assert.equal(hits, 0, step + " isn't read for " + program + " " + args.join(" "));
    }
    t.mock.restoreAll();
  }
});

test("Hardening: an obj import with unsaved edits stops a dotnet command that would otherwise be remembered, as an unsaved project file does, and no other", t => {
  const { root, tools, context } = fixture(t, { "App.csproj": "", "obj/App.csproj.x.targets": "<Project />", "sub/Lib.csproj": "" });
  placeholder(tools, "dotnet");
  const edited = new Set([path.join(root, "obj", "App.csproj.x.targets")]);
  const plan = (/** @type {string[]} */ args) => {
    /** @type {string | undefined} */
    let problem;
    const made = commandPlan({ ...context, dirty: (/** @type {string} */ file) => edited.has(file) }, { program: "dotnet", args }, code => { problem = code; });
    return { made, problem };
  };
  // MSBuild reads the copy on disk, so a build that would be remembered stops and the user is asked to save, as with an
  // unsaved project file.
  for (const args of [["build"], ["test"]]) assert.deepEqual(plan(args), { made: null, problem: "unsaved" });
  edited.add(path.join(root, "App.csproj"));
  assert.deepEqual(plan(["build"]), { made: null, problem: "unsaved" });
  edited.delete(path.join(root, "App.csproj"));
  // A command that couldn't be remembered gets its card: its approval doesn't depend on obj, which isn't read for it.
  for (const args of [["--version"], ["restore"], ["build", "-p:X=Y"], ["run"]]) {
    const { made, problem } = plan(args);
    assert.ok(made, args.join(" ") + ": " + problem);
    assert.equal(made.repeatable, false);
  }
  // Nor is one stopped that asks because another folder couldn't be read whole.
  const open = fs.opendirSync, other = path.join(root, "sub", "obj");
  fs.mkdirSync(other);
  t.mock.method(fs, "opendirSync", (/** @type {string} */ dir, /** @type {any[]} */ ...rest) => {
    if (dir === other) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return open(dir, ...rest);
  });
  const { made } = plan(["build", "sub/Lib.csproj"]);
  assert.ok(made);
  assert.equal(made.repeatable, false);
});

test("Hardening: a bash or sh word that starts with \"@\" asks, as Git Bash's runtime reads it as a file of more words", t => {
  const { tools, context } = fixture(t, { "@check": "echo saved", "check": "-c \"echo not stamped\"", "run.sh": "", "read.py": "", "read.cjs": "" });
  for (const name of ["bash", "sh", "node", "python"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // Started by a program that isn't its own, Git Bash's runtime puts the words of the file a word names after an "@"
  // in that word's place: `bash @check` runs the words in check, which nothing stamps, not the saved file @check.
  for (const program of ["bash", "sh"]) {
    const found = plan(program, ["@check"]);
    assert.ok(found, program);
    assert.equal(found.repeatable, false, program);
  }
  // Node.js and Python read such a name as the file it is.
  for (const [program, args] of /** @type {[string, string[]][]} */ ([["node", ["@check"]], ["python", ["@check"]], ["bash", ["run.sh"]]])) {
    assert.equal(plan(program, args)?.repeatable, true, program + " " + args.join(" "));
  }
});

test("Hardening: a \"..\" that starts a bash or sh flag's value goes up from the run folder, as one that starts a word does", t => {
  const { root, tools, context } = fixture(t, { "dir/nest/job.sh": "", "data.txt": "", "dir/ok.txt": "" });
  for (const name of ["bash", "sh"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args, cwd: "dir/nest" });
  // Solder reads `--input=../../data.txt` as a flag with the value ../../data.txt, which names no folder before it goes
  // up: the run folder and those above it are real.
  /** @type {[string, string[]][]} */
  const repeats = [
    ["bash", ["job.sh", "--input=../../data.txt"]], ["bash", ["job.sh", "--input=./../ok.txt"]], ["sh", ["job.sh", "--input=../ok.txt"]],
    ["bash", ["job.sh", "../../data.txt"]],
  ];
  for (const [program, args] of repeats) assert.equal(plan(program, args)?.repeatable, true, program + " " + args.join(" "));
  // A value that goes up after naming a junction still asks: Git Bash goes up from where it leads.
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(path.join(out, "deep"), { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.symlinkSync(path.join(out, "deep"), path.join(root, "dir", "nest", "sub"), "junction");
  const found = plan("bash", ["job.sh", "--input=sub/../../ok.txt"]);
  assert.ok(found);
  assert.equal(found.repeatable, false);
});

test("Hardening: a PowerShell script's word that starts with \"~\" asks, as -Path reads it from the home folder", t => {
  const { tools, context } = fixture(t, { "read.ps1": "", "~/d.txt": "", "p~q.txt": "", "~pq.txt": "" });
  placeholder(tools, "powershell");
  const plan = (/** @type {string[]} */ args) => commandPlan(context, { program: "powershell", args: ["-NoProfile", "-File", "read.ps1", ...args] });
  // A script that hands its arguments to -Path reads `~/d.txt` from the home folder, not the d.txt Solder stamps in the
  // working folder's "~" folder; a flag's value is a word the script may hand on too. Any word that starts so asks, as
  // for bash and sh.
  for (const args of [["~/d.txt"], ["~\\d.txt"], ["-Path", "~/d.txt"], ["--path=~/d.txt"], ["~pq.txt"]]) {
    const found = plan(args);
    assert.ok(found, args.join(" "));
    assert.equal(found.repeatable, false, args.join(" "));
  }
  // A "~" after the start is part of the name.
  for (const args of [["p~q.txt"], ["--path=p~q.txt"]]) assert.equal(plan(args)?.repeatable, true, args.join(" "));
});

test("Hardening: a bash, sh or PowerShell word holding only what the tool leaves as written repeats, as do quoted ones", t => {
  const { tools, context } = fixture(t, {
    "run.sh": "", "job.ps1": "", "tools (local)/check.sh": "", "data (copy).txt": "", "p(1).txt": "", "r}1.txt": "", "b].txt": "", "c[.txt": "",
    "Sam's file.txt": "", "sub/p(1).txt": "", "sub/p (1).txt": "", "sub/r}1.txt": "", "a[1] b.txt": "", "report[1].txt": "",
  });
  for (const name of ["bash", "sh", "powershell"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // Node.js quotes a word with a space, a tab or a double quote whole, and Git Bash's runtime takes a quoted word as
  // written. A bare word it takes as written unless it holds "[", "*", "?", "{" or "'", or starts with "~" or "@":
  // parentheses and a "}" change nothing by themselves, and "]" only after a "[". PowerShell's -File and -Path read
  // "]" as part of a name unless a "[" comes first.
  /** @type {[string, string[]][]} */
  const repeats = [
    ["bash", ["tools (local)/check.sh"]], ["sh", ["run.sh", "data (copy).txt"]], ["bash", ["run.sh", "p(1).txt"]], ["sh", ["run.sh", "r}1.txt"]],
    ["bash", ["run.sh", "b].txt"]], ["bash", ["run.sh", "Sam's file.txt"]], ["sh", ["run.sh", "sub\\p (1).txt"]], ["bash", ["run.sh", "a[1] b.txt"]],
    ["bash", ["run.sh", "--input=p(1).txt"]], ["powershell", ["-NoProfile", "-File", "job.ps1", "-Path", "b].txt"]],
    ["powershell", ["-File", "job.ps1", "p(1).txt", "Sam's file.txt"]],
  ];
  for (const [program, args] of repeats) assert.equal(plan(program, args)?.repeatable, true, program + " " + args.join(" "));
  // A backslash in a word the runtime reads as a pattern is taken as an escape and dropped: `sub\p(1).txt` reads
  // subp(1).txt. A "[" alone is kept to ask, with PowerShell too.
  /** @type {[string, string[]][]} */
  const asks = [
    ["bash", ["run.sh", "sub\\p(1).txt"]], ["sh", ["run.sh", "sub\\r}1.txt"]], ["bash", ["run.sh", "c[.txt"]],
    ["powershell", ["-File", "job.ps1", "-Path", "report[1].txt"]], ["powershell", ["-File", "job.ps1", "c[.txt"]],
  ];
  for (const [program, args] of asks) {
    const found = plan(program, args);
    assert.ok(found, program + " " + args.join(" "));
    assert.equal(found.repeatable, false, program + " " + args.join(" "));
  }
});

test("Hardening: names are matched as the tool matches them: folders named like files don't count, module names keep their case, and packages may have any letters", t => {
  const { root, tools, context } = fixture(t, { "script.py": "import json", "Json.py": "", "Tool.exe": "", "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />" });
  for (const name of ["python", "dotnet"]) placeholder(tools, name);
  const python = () => commandPlan(context, { program: "python", args: ["script.py"] });
  const dotnet = () => commandPlan(context, { program: "dotnet", args: ["build"] });
  const script = python(), build = dotnet();
  assert.equal(script?.repeatable, true);
  assert.equal(build?.repeatable, true);
  // A folder named like a program, a module file or an obj import is none: cmd.exe starts no folder, Python imports no
  // module from a folder named argparse.py, and MSBuild's imports match files only.
  for (const name of ["archive.exe", "node.cmd", "argparse.py", "obj/Empty.props", "obj/App.csproj.x.targets"]) fs.mkdirSync(path.join(root, name));
  assert.equal(python()?.stamp, script.stamp);
  const after = dotnet();
  assert.equal(after?.repeatable, true);
  assert.equal(after?.stamp, build.stamp);
  // Windows starts a program whatever the case of its name, so a rename that only changes the case changes nothing.
  fs.renameSync(path.join(root, "Tool.exe"), path.join(root, "tool.exe"));
  assert.equal(python()?.stamp, script.stamp);
  // Python matches a module's name in its case: Json.py never stands in for json, json.py does. So a rename that only
  // changes the case of a module's name asks again; its ending, which Python matches in any case, doesn't.
  fs.renameSync(path.join(root, "Json.py"), path.join(root, "json.py"));
  const renamed = python();
  assert.equal(renamed?.repeatable, true);
  assert.notEqual(renamed?.stamp, script.stamp);
  fs.renameSync(path.join(root, "json.py"), path.join(root, "json.PY"));
  assert.equal(python()?.stamp, renamed?.stamp);
  // A package's name may have any letters Python takes in a name.
  fs.mkdirSync(path.join(root, "café"));
  fs.writeFileSync(path.join(root, "café", "__init__.py"), "");
  const cafe = python();
  assert.equal(cafe?.repeatable, true);
  assert.notEqual(cafe?.stamp, renamed?.stamp);
});

test("Hardening: a package marker that can't be looked at makes the command ask, where one that isn't there doesn't", t => {
  const { root, tools, context } = fixture(t, { "script.py": "", "pkg/__init__.py": "", "space/x.txt": "" });
  placeholder(tools, "python");
  const plan = () => commandPlan(context, { program: "python", args: ["script.py"] });
  assert.equal(plan()?.repeatable, true);
  const stat = fs.statSync;
  const marker = path.join(root, "space", "__init__.py");
  t.mock.method(fs, "statSync", (/** @type {string} */ file, /** @type {any[]} */ ...rest) => {
    if (file === marker) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return stat(file, ...rest);
  });
  const found = plan();
  assert.ok(found);
  assert.equal(found.repeatable, false);
});

test("Hardening: a plan reads each folder once, and looks for package markers only so many times before it asks", t => {
  const { root, tools, context } = fixture(t, {
    "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />", "script.py": "", "pkg/__init__.py": "", "package.json": "{}", "verify.cjs": "",
    "tests/test_a.py": "",
  });
  for (const name of ["dotnet", "python", "node"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // The run folder serves the manifests, the programs and the modules, and a named project's obj is the run folder's.
  const open = fs.opendirSync;
  /** @type {Map<string, number>} */
  const opened = new Map();
  t.mock.method(fs, "opendirSync", (/** @type {string} */ dir, /** @type {any[]} */ ...rest) => {
    const id = String(dir).toLowerCase();
    opened.set(id, (opened.get(id) ?? 0) + 1);
    return open(dir, ...rest);
  });
  /** @type {[string, string[]][]} */
  const commands = [["dotnet", ["build", "App.csproj"]], ["dotnet", ["build"]], ["python", ["script.py"]], ["node", ["verify.cjs"]],
    ["python", ["-m", "pytest", "tests/test_a.py"]]];
  for (const [program, args] of commands) {
    opened.clear();
    assert.equal(plan(program, args)?.repeatable, true, program + " " + args.join(" "));
    for (const [dir, times] of opened) assert.equal(times, 1, program + " " + args.join(" ") + ": " + dir);
  }
  t.mock.restoreAll();
  // A folder Python could import a package from costs a lookup for each marker it lacks, four at most; past 1,024 the
  // command asks. A name Python can't import costs none.
  const stat = fs.statSync;
  let probes = 0;
  t.mock.method(fs, "statSync", (/** @type {string} */ file, /** @type {any[]} */ ...rest) => {
    if (/__init__\.py[wcd]?$/i.test(String(file))) probes++;
    return stat(file, ...rest);
  });
  for (let at = 0; at < 1000; at++) fs.mkdirSync(path.join(root, "data-" + at));
  for (let at = 0; at < 250; at++) fs.mkdirSync(path.join(root, "part" + at));
  assert.equal(plan("python", ["script.py"])?.repeatable, true);
  assert.ok(probes <= 1024, String(probes));
  for (let at = 250; at < 300; at++) fs.mkdirSync(path.join(root, "part" + at));
  probes = 0;
  const many = plan("python", ["script.py"]);
  assert.ok(many);
  assert.equal(many.repeatable, false);
  assert.ok(probes <= 1025, String(probes));
  // More such folders than lookups asks before any is looked in.
  for (let at = 300; at < 1100; at++) fs.mkdirSync(path.join(root, "part" + at));
  probes = 0;
  assert.equal(plan("python", ["script.py"])?.repeatable, false);
  assert.equal(probes, 0);
});

test("Hardening: the folders whose names a plan stamps may hold 16,384 entries together; one more asks, and none is read in part", t => {
  const { root, tools, context } = fixture(t, { "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />", "obj/script.py": "import json" });
  for (const name of ["python", "dotnet"]) placeholder(tools, name);
  // dotnet reads the run folder and its obj; a script in obj is run with the run folder's programs and obj's modules.
  /** @type {[string, string[]][]} */
  const commands = [["dotnet", ["build"]], ["python", ["obj/script.py"]]];
  const obj = path.join(root, "obj");
  for (let at = fs.readdirSync(obj).length + fs.readdirSync(root).length; at < 16384; at++) {
    fs.writeFileSync(path.join(obj, "data" + String(at).padStart(5, "0") + ".txt"), "");
  }
  for (const [program, args] of commands) assert.equal(commandPlan(context, { program, args })?.repeatable, true, program);
  // One more, which comes after all the others: a list cut short at the limit wouldn't have it.
  fs.writeFileSync(path.join(obj, "zz.targets"), "<Project />");
  for (const [program, args] of commands) {
    const over = commandPlan(context, { program, args });
    assert.ok(over, program);
    assert.equal(over.repeatable, false, program);
  }
});

test("Hardening: a program added to npm's node_modules\\.bin, from the run folder up to the working folder, asks again", t => {
  const script = (/** @type {string} */ line) => JSON.stringify({ scripts: { test: line } });
  const { root, tools, context } = fixture(t, {
    "package.json": script("node verify.cjs"), "verify.cjs": "", "sub/package.json": script("node verify.cjs"), "sub/verify.cjs": "",
    "node_modules/.bin/eslint.cmd": "@echo v1", "node_modules/.bin/eslint": "", "node_modules/.bin/eslint.ps1": "",
  });
  placeholder(tools, "node");
  // npm's launcher beside its Node.js, as the npm test above has it.
  const home = folder(t, "run node home ");
  placeholder(home, "node");
  fs.mkdirSync(path.join(home, "node_modules", "npm", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, win ? "npm.cmd" : "npm"), "");
  fs.writeFileSync(path.join(home, "node_modules", "npm", "bin", "npm-cli.js"), "");
  const env = envWith(tools, home);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan({ ...context, env }, { program, args, cwd });
  // npm puts the node_modules\.bin of the package's folder and of each folder above it first on its script line's
  // search path, where cmd.exe starts a node.cmd in place of node.
  for (const [cwd, where] of [["", "node_modules/.bin"], ["sub", "sub/node_modules/.bin"], ["sub", "node_modules/.bin"]]) {
    for (const name of ["node.cmd", "node.EXE", "Node.bat"]) {
      const before = plan("npm", ["test"], cwd);
      assert.equal(before?.repeatable, true, cwd);
      const file = path.join(root, where, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "@echo other");
      const after = plan("npm", ["test"], cwd);
      assert.equal(after?.repeatable, true, cwd + ": " + where + "/" + name);
      assert.equal(after.key, before.key);
      assert.notEqual(after.stamp, before.stamp, cwd + ": " + where + "/" + name);
      fs.rmSync(file);
      assert.equal(plan("npm", ["test"], cwd)?.stamp, before.stamp, "and back again");
    }
  }
  // A tool's shim rebuilt in place keeps the stamp, as do the names cmd.exe doesn't start (npm's extension-less and
  // PowerShell shims). Node.js alone doesn't read the folder.
  const npm = plan("npm", ["test"]), node = plan("node", ["verify.cjs"]);
  fs.writeFileSync(path.join(root, "node_modules", ".bin", "eslint.cmd"), "@echo v2");
  for (const name of ["node", "node.ps1"]) fs.writeFileSync(path.join(root, "node_modules", ".bin", name), "");
  assert.equal(plan("npm", ["test"])?.stamp, npm?.stamp);
  fs.writeFileSync(path.join(root, "node_modules", ".bin", "node.cmd"), "");
  assert.equal(plan("node", ["verify.cjs"])?.stamp, node?.stamp);
  assert.notEqual(plan("npm", ["test"])?.stamp, npm?.stamp);
  // A .bin that can't be read makes npm ask; it never stops it. Nothing more is read once one fails: not the working
  // folder's .bin after sub's.
  const open = fs.opendirSync;
  /** @type {string[]} */
  let opened = [];
  let failing = "";
  t.mock.method(fs, "opendirSync", (/** @type {string} */ dir, /** @type {any[]} */ ...rest) => {
    opened.push(dir);
    if (dir === failing) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return open(dir, ...rest);
  });
  for (const cwd of ["", "sub"]) {
    failing = path.join(root, cwd, "node_modules", ".bin");
    opened = [];
    const denied = plan("npm", ["test"], cwd);
    assert.ok(denied, cwd);
    assert.equal(denied.repeatable, false, cwd);
    assert.deepEqual(opened.slice(opened.indexOf(failing) + 1), [], cwd);
  }
});

test("Hardening: each check a weakened copy of this hardening kept passing the tests with still holds", t => {
  const { root, tools, context } = fixture(t, {
    "run.sh": "", "script.py": "import json", "App.csproj": "", "obj/App.csproj.nuget.g.props": "<Project />", "sub/p(1.txt": "", "sub/p)1.txt": "",
    "real/check.py": "",
  });
  for (const name of ["bash", "python", "dotnet"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // Either parenthesis alone, beside a backslash, has Git Bash's runtime drop the backslash.
  for (const word of ["sub\\p(1.txt", "sub\\p)1.txt"]) {
    const found = plan("bash", ["run.sh", word]);
    assert.ok(found, word);
    assert.equal(found.repeatable, false, word);
  }
  /** That a change made by `change` gives the command another stamp it can still repeat with. @param {string} program
   * @param {string[]} args @param {() => void} change @param {string} what */
  const changes = (program, args, change, what) => {
    const before = plan(program, args);
    assert.equal(before?.repeatable, true, what);
    change();
    const after = plan(program, args);
    assert.equal(after?.repeatable, true, what);
    assert.notEqual(after.stamp, before.stamp, what);
  };
  // MSBuild imports obj's files whatever the case of their ending (real MSBuild imported App.csproj.upper.TARGETS).
  changes("dotnet", ["build"], () => fs.writeFileSync(path.join(root, "obj", "App.csproj.X.PROPS"), "<Project />"), "obj X.PROPS");
  // Python reads a module's ending in any case (real Python imported json.PY in place of json), and takes a folder as
  // a package by any of its markers, a folder reached through a junction too.
  changes("python", ["script.py"], () => fs.writeFileSync(path.join(root, "json.PY"), ""), "json.PY");
  for (const marker of ["__init__.pyw", "__init__.pyd"]) {
    const folder = path.join(root, "pkg_" + marker.slice(-1));
    fs.mkdirSync(folder);
    changes("python", ["script.py"], () => fs.writeFileSync(path.join(folder, marker), ""), marker);
  }
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(out, { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "__init__.py"), "");
  changes("python", ["script.py"], () => fs.symlinkSync(out, path.join(root, "unittest"), "junction"), "a junction to a package");
  // Python matches a package's name in its case too: a JSON package stands in for nothing, a json package for json.
  fs.mkdirSync(path.join(root, "JSON"));
  fs.writeFileSync(path.join(root, "JSON", "__init__.py"), "");
  changes("python", ["script.py"], () => fs.renameSync(path.join(root, "JSON"), path.join(root, "json")), "JSON renamed json");
  // A marker is a file: a folder named __init__.py makes no package, and neither does a file with a name Python could
  // import, so 1,100 of them beside a script leave every lookup to spare.
  const unchanged = plan("python", ["script.py"]);
  fs.mkdirSync(path.join(root, "csv", "__init__.py"), { recursive: true });
  assert.equal(plan("python", ["script.py"])?.stamp, unchanged?.stamp, "a folder named __init__.py");
  fs.mkdirSync(path.join(root, "files"));
  fs.writeFileSync(path.join(root, "files", "check.py"), "");
  for (let at = 0; at < 1100; at++) fs.writeFileSync(path.join(root, "files", "LICENSE" + at), "");
  assert.equal(plan("python", ["files/check.py"])?.repeatable, true, "files named like packages");
  // A regular file named obj holds no imports, as a missing obj holds none.
  fs.mkdirSync(path.join(root, "proj"));
  fs.writeFileSync(path.join(root, "proj", "obj"), "");
  fs.writeFileSync(path.join(root, "proj", "App.csproj"), "");
  assert.equal(plan("dotnet", ["build", "proj/App.csproj"])?.repeatable, true, "a file named obj");
  // A link to a file: Python may look in the real folder of a script that is one, and MSBuild in a project's, so the
  // names there count, beside those in the link's own folder. Windows lets only some users make a link to a file; for
  // the others, a copy's real path is given as Windows would give the link's. Folders whose real paths are given
  // stand for those Node.js might not call links.
  /** @type {Map<string, string>} */
  const realOf = new Map();
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ file, /** @type {any[]} */ ...rest) => realOf.get(file) ?? real(file, ...rest));
  const link = (/** @type {string} */ target, /** @type {string} */ at) => {
    try { fs.symlinkSync(target, at, "file"); } catch { fs.copyFileSync(target, at); realOf.set(at, target); }
  };
  link(path.join(root, "real", "check.py"), path.join(root, "check.py"));
  changes("python", ["check.py"], () => fs.writeFileSync(path.join(root, "real", "argparse.py"), ""), "the real folder");
  changes("python", ["check.py"], () => fs.writeFileSync(path.join(root, "logging.py"), ""), "the link's own folder");
  fs.writeFileSync(path.join(root, "real", "App.csproj"), "");
  fs.rmSync(path.join(root, "proj", "App.csproj"));
  link(path.join(root, "real", "App.csproj"), path.join(root, "proj", "App.csproj"));
  changes("dotnet", ["build", "proj/App.csproj"], () => fs.writeFileSync(path.join(root, "real", "tool.cmd"), ""), "the project's real folder");
  changes("dotnet", ["build", "proj/App.csproj"], () => {
    fs.mkdirSync(path.join(root, "real", "obj"));
    fs.writeFileSync(path.join(root, "real", "obj", "App.csproj.x.targets"), "<Project />");
  }, "the project's real obj");
  // Git Bash reads a word with no ".." where Solder does, through a link or not. One that goes up a ".." after a link,
  // or after a folder whose real path is elsewhere, asks, even where the link's real path is given as its own.
  const inside = path.join(root, "inside");
  fs.symlinkSync(path.join(root, "sub"), inside, "junction");
  fs.writeFileSync(path.join(root, "sub", "data.txt"), "");
  assert.equal(plan("bash", ["run.sh", "inside/data.txt"])?.repeatable, true, "through a junction");
  realOf.set(inside, inside);
  realOf.set(path.join(root, "real"), path.join(path.dirname(root), "elsewhere"));
  for (const word of ["inside/../run.sh", "real/../run.sh"]) {
    const found = plan("bash", ["run.sh", word]);
    assert.ok(found, word);
    assert.equal(found.repeatable, false, word);
  }
});

test("Hardening: a plan looks for 1,024 package markers at most, and asks before looking when more folders could be packages", t => {
  const { root, tools, context } = fixture(t, { "a/script.py": "", "b/script.py": "" });
  placeholder(tools, "python");
  const plan = (/** @type {string} */ script) => commandPlan(context, { program: "python", args: [script] });
  const stat = fs.statSync;
  let probes = 0;
  t.mock.method(fs, "statSync", (/** @type {string} */ file, /** @type {any[]} */ ...rest) => {
    if (/__init__\.py[wcd]?$/i.test(String(file))) probes++;
    return stat(file, ...rest);
  });
  /** Packages `from` to `to` in `dir`, each found by its first lookup. @param {string} dir @param {number} from @param {number} to */
  const packages = (dir, from, to) => {
    for (let at = from; at < to; at++) {
      fs.mkdirSync(path.join(root, dir, "p" + at));
      fs.writeFileSync(path.join(root, dir, "p" + at, "__init__.py"), "");
    }
  };
  /** That `script` repeats or asks after `lookups` lookups. @param {string} script @param {boolean} repeats @param {number} lookups */
  const check = (script, repeats, lookups) => {
    probes = 0;
    const found = plan(script);
    assert.ok(found, script);
    assert.equal(found.repeatable, repeats, script);
    assert.equal(probes, lookups, script);
  };
  // 1,024 packages, a lookup each, are all looked at. One more asks before any is.
  packages("a", 0, 1024);
  check("a/script.py", true, 1024);
  packages("a", 1024, 1025);
  check("a/script.py", false, 0);
  // A folder that is no package takes four: with 1,020 packages that's 1,024 lookups. One more package would take a
  // 1,025th, so the command asks instead.
  packages("b", 0, 1020);
  fs.mkdirSync(path.join(root, "b", "plain"));
  check("b/script.py", true, 1024);
  packages("b", 1020, 1021);
  check("b/script.py", false, 1024);
});

test("Hardening: a clicked command may start once only when its two plans differ where one couldn't read names or obj whole", t => {
  const { root, tools, context } = fixture(t, { "App.csproj": "<Project />", "obj/A.props": "<Project />", "obj/B.targets": "<Project />" });
  placeholder(tools, "dotnet");
  const { startsOnce } = require("../src/command-runner.js");
  const read = fs.readFileSync, real = fs.realpathSync.native;
  const b = path.join(root, "obj", "B.targets"), a = path.join(root, "obj", "A.props");
  let unreadable = "", outside = "";
  t.mock.method(fs, "readFileSync", (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
    if (p === unreadable) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return read(p, ...rest);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => p === outside ? path.join(path.dirname(root), "elsewhere.props") : real(p));
  const plan = () => {
    const made = commandPlan(context, { program: "dotnet", args: ["build"] });
    assert.ok(made);
    return made;
  };
  const whole = plan();
  assert.equal(whole.repeatable, true);
  unreadable = b;
  const partial = plan();
  assert.equal(partial.repeatable, false);
  assert.notEqual(partial.stamp, whole.stamp);
  // Either way round, and with neither plan whole.
  assert.equal(startsOnce(whole, partial), true);
  assert.equal(startsOnce(partial, whole), true);
  assert.equal(startsOnce(partial, partial), true);
  assert.equal(startsOnce(whole, whole), false, "two whole plans have nothing to excuse");
  // An import both read, changed; another added to an obj both listed whole; the project file changed.
  fs.writeFileSync(a, "<Project><Import Project=\"x\" /></Project>");
  assert.equal(startsOnce(whole, plan()), false, "an import both read changed");
  fs.writeFileSync(a, "<Project />");
  fs.writeFileSync(path.join(root, "obj", "C.targets"), "<Project />");
  assert.equal(startsOnce(whole, plan()), false, "an import added");
  fs.rmSync(path.join(root, "obj", "C.targets"));
  fs.writeFileSync(path.join(root, "App.csproj"), "<Project></Project>");
  assert.equal(startsOnce(whole, plan()), false, "the project file changed");
  fs.writeFileSync(path.join(root, "App.csproj"), "<Project />");
  assert.equal(startsOnce(whole, plan()), true, "back as it was");
  // A program name added to the run folder, which both read whole.
  fs.writeFileSync(path.join(root, "tool.cmd"), "");
  assert.equal(startsOnce(whole, plan()), false, "a program added");
  fs.rmSync(path.join(root, "tool.cmd"));
  // An import that now leads outside is known to have changed, though it makes the plan incomplete too.
  unreadable = "";
  outside = a;
  const led = plan();
  assert.equal(led.repeatable, false);
  assert.equal(startsOnce(whole, led), false, "an import leading outside");
  outside = "";
  // An import with unsaved edits is known for what it is: with another unreadable, the card's plan isn't refused, and
  // once the import is saved with other contents, it has changed. Unsaved on both, it hasn't.
  unreadable = b;
  const dirty = commandPlan({ ...context, dirty: (/** @type {string} */ file) => file === a }, { program: "dotnet", args: ["build"] });
  assert.ok(dirty && !dirty.repeatable);
  assert.equal(startsOnce(dirty, dirty), true, "unsaved on both");
  unreadable = "";
  fs.writeFileSync(a, "<Project><Import Project=\"x\" /></Project>");
  assert.equal(startsOnce(dirty, plan()), false, "saved with other contents by the click");
  fs.writeFileSync(a, "<Project />");
  // Plans without what the stamp rests on, or from another command, never start.
  assert.equal(startsOnce(whole, { ...partial, scan: undefined }), false);
  assert.equal(startsOnce(whole, commandPlan(context, { program: "dotnet", args: ["build", "--no-restore"] })), false);
});

test("Hardening: the 1,024 package lookups are shared by every folder a plan looks in, such as pytest's test folder and the run folder", t => {
  const { root, tools, context } = fixture(t, { "tests/test_a.py": "def test_a(): pass\n" });
  placeholder(tools, "python");
  const stat = fs.statSync;
  let probes = 0;
  t.mock.method(fs, "statSync", (/** @type {string} */ file, /** @type {any[]} */ ...rest) => {
    if (/__init__\.py[wcd]?$/i.test(String(file))) probes++;
    return stat(file, ...rest);
  });
  for (let at = 0; at < 128; at++) {
    fs.mkdirSync(path.join(root, "p" + at));
    fs.mkdirSync(path.join(root, "tests", "q" + at));
  }
  const plan = () => {
    probes = 0;
    return commandPlan(context, { program: "python", args: ["-m", "pytest", "tests/test_a.py"] });
  };
  // Four lookups each for the 128 plain folders and tests at the root, and for the 128 beside test_a.py: 1,028 in all,
  // past the limit together though neither folder is alone. The command asks at the 1,025th.
  assert.equal(plan()?.repeatable, false);
  assert.equal(probes, 1024);
  // One folder fewer takes 1,024: remembered.
  fs.rmdirSync(path.join(root, "tests", "q127"));
  assert.equal(plan()?.repeatable, true);
  assert.equal(probes, 1024);
});

test("Hardening: a bash or sh word that goes up a \"..\" in a full path, or after a link, asks", t => {
  const { root, tools, context } = fixture(t, { "run.sh": "", "sub/keep.txt": "", "data.txt": "" });
  for (const name of ["bash", "sh"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string} */ word) => commandPlan(context, { program, args: ["run.sh", word] })?.repeatable;
  for (const program of ["bash", "sh"]) {
    assert.equal(plan(program, "sub/../data.txt"), true, program);
    if (win) {
      // A full path is one word Solder doesn't follow folder by folder from the run folder, so with a ".." it asks; the
      // same file named without one repeats.
      assert.equal(plan(program, root + "\\data.txt"), true, program);
      assert.equal(plan(program, root + "\\sub\\..\\data.txt"), false, program);
      assert.equal(plan(program, root.replace(/\\/g, "/") + "/sub/../data.txt"), false, program);
    }
  }
  // A link before the "..": Git Bash would go up from where it leads. Windows may not let this account make one; a
  // junction is tested above.
  try { fs.symlinkSync(path.join(root, "sub"), path.join(root, "link"), "dir"); } catch (error) {
    t.skip(`the link half: this account can't make a directory link here (${/** @type {any} */ (error).code})`);
    return;
  }
  for (const program of ["bash", "sh"]) assert.equal(plan(program, "link/../data.txt"), false, program);
});

test("Hardening: folders whose names differ only in case, in a folder Windows treats case-sensitively, are each scanned", { skip: !win && "Needs Windows' case-sensitive folders" }, t => {
  const { root, tools, context } = fixture(t);
  for (const name of ["python", "dotnet"]) placeholder(tools, name);
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  // As WSL makes folders on a Windows drive, or fsutil does. Without it there are no such folders to tell apart.
  const made = require("node:child_process").spawnSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "fsutil.exe"),
    ["file", "setCaseSensitiveInfo", work, "enable"], { windowsHide: true });
  if (made.status !== 0) return t.skip("This account can't make a folder case-sensitive");
  for (const [name, text] of Object.entries({ "tests/test_a.py": "", "TESTS/test_b.py": "", "app/A.csproj": "<Project />", "APP/B.csproj": "<Project />",
    "app/obj/keep.txt": "", "APP/obj/keep.txt": "" })) {
    fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    fs.writeFileSync(path.join(work, name), text);
  }
  assert.deepEqual(fs.readdirSync(work).sort(), ["APP", "TESTS", "app", "tests"]);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan({ ...context, cwd: work }, { program, args });
  const pytest = ["python", ["-m", "pytest", "tests/test_a.py", "TESTS/test_b.py"]], build = ["dotnet", ["build", "app/A.csproj", "APP/B.csproj"]];
  for (const [[program, args], added] of /** @type {[[string, string[]], string][]} */ ([[pytest, "tests/json.py"], [pytest, "TESTS/json.py"],
    [build, "app/git.cmd"], [build, "APP/git.cmd"], [build, "app/obj/A.csproj.x.targets"], [build, "APP/obj/B.csproj.x.targets"]])) {
    const before = plan(program, args);
    assert.equal(before?.repeatable, true, program + ": " + added);
    fs.writeFileSync(path.join(work, added), "<Project />");
    const after = plan(program, args);
    assert.equal(after?.repeatable, true, program + ": " + added);
    assert.notEqual(after.stamp, before.stamp, program + ": " + added);
    fs.rmSync(path.join(work, added));
  }
});

test("Hardening: a named project's folder written in another case is read once, and what it holds is still stamped", { skip: !win && "Needs Windows' names in any case" }, t => {
  const { root, tools, context } = fixture(t, { "app/Lib.csproj": "<Project />", "app/Directory.Build.props": "<Project />", "app/obj/Lib.csproj.x.targets": "<Project />" });
  placeholder(tools, "dotnet");
  const plan = () => commandPlan(context, { program: "dotnet", args: ["build", "APP/Lib.csproj"] });
  const open = fs.opendirSync;
  /** @type {Map<string, number>} */
  const opened = new Map();
  t.mock.method(fs, "opendirSync", (/** @type {string} */ dir, /** @type {any[]} */ ...rest) => {
    const id = String(dir).toLowerCase();
    opened.set(id, (opened.get(id) ?? 0) + 1);
    return open(dir, ...rest);
  });
  const before = plan();
  assert.equal(before?.repeatable, true);
  assert.equal(opened.get(path.join(root, "app").toLowerCase()), 1, "APP and app are one folder");
  for (const [dir, times] of opened) assert.equal(times, 1, dir);
  let last = before.stamp;
  // The walk under each spelling still stamps the project's settings, and the scan its obj imports and programs.
  for (const [name, text] of [["app/Directory.Build.props", "<Project><!-- changed --></Project>"], ["app/obj/Lib.csproj.y.targets", "<Project />"],
    ["app/git.cmd", ""]]) {
    fs.writeFileSync(path.join(root, name), text);
    const now = plan()?.stamp;
    assert.notEqual(now, last, name);
    last = now;
  }
});

test("Hardening: a PowerShell word that holds a backtick asks, as PowerShell drops one before a backtick, \"[\" or \"]\"", t => {
  const { tools, context } = fixture(t, {
    "a``b.ps1": "", "a`]b.ps1": "", "a`b.ps1": "", "job.ps1": "", "verify.cjs": "", "p`]q.txt": "", "p``q.txt": "", "p`q.txt": "", "p]q.txt": "",
  });
  for (const name of ["powershell", "pwsh"]) placeholder(tools, name);
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // -File reads a``b.ps1 as a`b.ps1 and a`]b.ps1 as a]b.ps1, and -Path reads p`]q.txt as p]q.txt and p``q.txt as
  // p`q.txt: once the model writes that file, a remembered command would run or read it in place of the stamped one.
  // No saved name needs a backtick, so any word holding one asks: the script, an argument or a flag's value.
  for (const program of ["powershell", "pwsh"]) {
    for (const args of [
      ["-NoProfile", "-File", "a``b.ps1"], ["-File", "a`]b.ps1"], ["-File", "a`b.ps1"], ["-File", "job.ps1", "-Path", "p`]q.txt"],
      ["-File", "job.ps1", "p``q.txt"], ["-File", "job.ps1", "-Path", "p`q.txt"], ["-File", "job.ps1", "--path=p`q.txt"],
    ]) {
      const found = plan(program, args);
      assert.ok(found, program + " " + args.join(" "));
      assert.equal(found.repeatable, false, program + " " + args.join(" "));
    }
  }
  // Without one, a "]" alone is part of the name, as before; and Node.js reads a backtick as written.
  assert.equal(plan("powershell", ["-File", "job.ps1", "-Path", "p]q.txt"])?.repeatable, true);
  assert.equal(plan("node", ["verify.cjs", "p`q.txt"])?.repeatable, true);
});

test("Hardening: a bash or sh word holding \"=\" that isn't a flag is read as a path, so going up a \"..\" through a junction or a missing name asks", t => {
  const { root, tools, context } = fixture(t, { "run.sh": "", "a=b.txt": "", "sub/keep.txt": "" });
  for (const name of ["bash", "sh"]) placeholder(tools, name);
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(path.join(out, "deep"), { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "a=b.txt"), "outside");
  fs.symlinkSync(path.join(out, "deep"), path.join(root, "lnk"), "junction");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args) => commandPlan(context, { program, args });
  // Only a word that starts with "-" is a flag whose value is read apart. lnk/../a=b.txt is a path, which Git Bash
  // follows through lnk first: read as a flag, only "b.txt" would be looked at, and that goes up nowhere.
  for (const [program, args] of /** @type {[string, string[]][]} */ ([["bash", ["run.sh", "lnk/../a=b.txt"]], ["sh", ["run.sh", "gone/../a=b.txt"]]])) {
    const found = plan(program, args);
    assert.ok(found, program + " " + args.join(" "));
    assert.equal(found.repeatable, false, program + " " + args.join(" "));
  }
  // Through a real folder it is remembered.
  assert.equal(plan("bash", ["run.sh", "sub/../a=b.txt"])?.repeatable, true);
});

test("Hardening: a bash or sh flag word that goes up a \"..\" is checked whole too, as a script may read the whole word as a path", t => {
  const { root, tools, context } = fixture(t, { "run.sh": "", "data.txt": "", "sub/keep.txt": "" });
  for (const name of ["bash", "sh"]) placeholder(tools, name);
  const out = path.join(path.dirname(root), path.basename(root) + " outside");
  fs.mkdirSync(path.join(out, "deep"), { recursive: true });
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "data.txt"), "outside");
  const plan = (/** @type {string} */ program, /** @type {string[]} */ args, cwd = "") => commandPlan(context, { program, args, cwd });
  const word = "--x=sub/../data.txt";
  // The value goes up through the real folder sub, or from the run folder, and nothing is named like the whole word's
  // first part: remembered.
  for (const [args, cwd] of /** @type {[string[], string?][]} */ ([[["run.sh", word]], [["run.sh", "--input=sub/./../data.txt"]], [["../run.sh", "--input=./../data.txt"], "sub"]])) {
    assert.equal(plan("bash", args, cwd)?.repeatable, true, args.join(" "));
  }
  // A junction named like the flag, beside the real sub: a script that reads the whole word as a path (cat "$1") goes
  // through it, and Git Bash follows it before it goes up, to the data.txt outside.
  fs.symlinkSync(path.join(out, "deep"), path.join(root, "--x=sub"), "junction");
  for (const program of ["bash", "sh"]) {
    const found = plan(program, ["run.sh", word]);
    assert.ok(found, program);
    assert.equal(found.repeatable, false, program);
  }
  fs.rmSync(path.join(root, "--x=sub"), { recursive: true });
  // So does a file of that name, or a Windows shortcut Git Bash could follow by it.
  for (const name of ["--x=sub", "--x=sub.lnk"]) {
    fs.writeFileSync(path.join(root, name), "");
    assert.equal(plan("bash", ["run.sh", word])?.repeatable, false, name);
    fs.rmSync(path.join(root, name));
  }
  assert.equal(plan("bash", ["run.sh", word])?.repeatable, true, "back as it was");
});

test("Hardening: npm's node_modules\\.bin is checked from the run folder up to the workspace folder that holds the working folder", t => {
  const { root: ws, tools, context } = fixture(t, {
    "app/package.json": JSON.stringify({ scripts: { test: "node verify.cjs" } }), "app/verify.cjs": "", "staging/.bin/keep.txt": "",
  });
  placeholder(tools, "node");
  const home = folder(t, "run node home ");
  placeholder(home, "node");
  fs.mkdirSync(path.join(home, "node_modules", "npm", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, win ? "npm.cmd" : "npm"), "");
  fs.writeFileSync(path.join(home, "node_modules", "npm", "bin", "npm-cli.js"), "");
  const app = path.join(ws, "app");
  const plan = (/** @type {string[]} */ folders) => commandPlan({ ...context, cwd: app, env: envWith(tools, home), folders }, { program: "npm", args: ["test"] });
  // The working folder is a subfolder of the workspace folder, as "Work in this folder" makes it. npm puts the
  // node_modules\.bin of every folder above the package's first on its script line's search path, and the model can make
  // one in the workspace folder without being asked: write staging\.bin\node.cmd, then move staging to node_modules.
  const before = plan([ws]), alone = plan([]), nested = plan([ws, app]);
  assert.equal(before?.repeatable, true);
  assert.equal(nested?.stamp, before?.stamp);
  if (win) {
    fs.writeFileSync(path.join(ws, "staging", ".bin", "node.cmd"), "@echo other");
    fs.renameSync(path.join(ws, "staging"), path.join(ws, "node_modules"));
    const after = plan([ws]);
    assert.equal(after?.repeatable, true);
    assert.equal(after.key, before.key);
    assert.notEqual(after.stamp, before.stamp, "a node.cmd in the workspace folder's node_modules\\.bin");
    // Workspace folders that nest, the outer one listed first: up to the outer one still.
    assert.notEqual(plan([ws, app])?.stamp, nested?.stamp, "the outer of two nested workspace folders, listed first");
    // With no workspace folder above it, the working folder is as far as it goes, as before.
    assert.equal(plan([])?.stamp, alone?.stamp);
  }
});
