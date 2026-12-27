// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { testFiles, testPlan, testReport, executeTests, trustedRuntime, TestPermissions } = require("../src/test-runner.js");
const { TESTS } = require("../src/prompt.js");

const native = path.basename(process.execPath) === (process.platform === "win32" ? "node.exe" : "node") && Number(process.versions.node.split(".")[0]) >= 24;
const local = { skip: !native && "Needs a standalone Node.js 24+ runtime" };
const input = { files: ["sum.test.cjs"] };
const suite = 'const test = require("node:test"), assert = require("node:assert/strict");\n';

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  // Under the temp folder's real path: a TEMP given by its 8.3 short name (C:\Users\RUNNER~1\…) isn't a real path.
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "test-run-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  const context = { cwd, program: process.execPath, folders: [cwd], binding: "fixture", dirty: () => false };
  const target = path.join(cwd, input.files[0]);
  fs.writeFileSync(target, suite + 'test("sum", () => assert.equal(1+2,3));');
  const plan = testPlan(context, input);
  assert.ok(plan);
  return { cwd, context, target, plan };
}

test("Only named JavaScript tests relative to one location are accepted", () => {
  for (const files of [["a.test.js"], ["test/sub dir/b.spec.mjs", "test.js", "api.test.cjs"]]) {
    assert.deepEqual(testFiles({ files, scratch: true }), files);
  }
  assert.deepEqual(testFiles({ files: ["test\\app.test.js", "./sub/b.spec.cjs", ".\\nested\\c.test.mjs"] }),
    ["test/app.test.js", "sub/b.spec.cjs", "nested/c.test.mjs"]);
  for (const name of ["", "README.md", "src/app.js", "test.js/..", "x.test.js\n", "src\ttest.js", "/a.test.js", "\\a.test.js",
    "d:/x.test.js", "d:\\x.test.js", "\\\\server\\share\\a.test.js", "../test.js", "..\\test.js", "test\\..\\a.test.js",
    "src//test.js", "src\\\\test.js", "src/./test.js", ".hidden/a.test.js", "*.test.js", "a[1].test.js", "--test.js",
    "AUX.test.js", "Node_Modules/x.test.js", "a. /b.test.js", "b.test.js ", "file:test.js", 5, {}, false]) {
    assert.equal(testFiles({ files: [name] }), null, String(name));
  }
  for (const args of [{}, null, [], { files: [] }, { files: "test.js" }, { ...input, command: "anything" },
    { ...input, env: {} }, { ...input, scratch: "false" }, { files: ["a.test.js", "A.test.js"] },
    { files: ["test\\a.test.js", "test/a.test.js"] },
    { files: Array.from({ length: 9 }, (_, n) => n + ".test.js") }]) assert.equal(testFiles(args), null);
});

test("No program search, implicit arguments, directories, linked tests or dirty buffers", local, t => {
  const { cwd, plan, context, target } = fixture(t);
  assert.equal(trustedRuntime(path.basename(process.execPath), [cwd]), false);
  assert.equal(trustedRuntime(process.execPath, [path.dirname(process.execPath)]), false);
  assert.equal(testPlan({ ...context, dirty: () => true }, input), null);
  assert.equal(testPlan({ ...context, binding: "" }, input), null);
  assert.equal(testPlan({ ...context, cwd: path.parse(cwd).root }, input), null);
  assert.equal(testPlan(context, { files: ["missing.test.js"] }), null);
  fs.mkdirSync(path.join(cwd, "dir.test.js"));
  assert.equal(testPlan(context, { files: ["dir.test.js"] }), null);
  assert.deepEqual(plan.argv.slice(-2), ["--", "./sum.test.cjs"]);
  assert.deepEqual(plan.argv.slice(0,-2), ["--permission", "--allow-fs-read=.", "--test", "--test-isolation=none", "--test-reporter=tap", "--test-timeout=30000"]);
  fs.linkSync(target, path.join(cwd, "alias.test.cjs"));
  assert.equal(testPlan(context, input), null);
  assert.equal(testPlan(context, { files: ["alias.test.cjs"] }), null);
});

test("Approval binds the command, scope, chat, recipient and test content and can be revoked", local, t => {
  const { plan, context, target, cwd } = fixture(t);
  const grants = new TestPermissions();
  assert.equal(grants.count("one"), 0);
  grants.remember("one", plan);
  assert.equal(grants.count("one"), 1);
  assert.equal(grants.allows("two", plan), false);
  assert.equal(new TestPermissions().allows("one", plan), false);
  const other = testPlan({ ...context, binding: "changed" }, input);
  assert.ok(other);
  assert.equal(grants.allows("one", other), false);
  fs.writeFileSync(path.join(cwd, "second.spec.js"), "");
  const pair = testPlan(context, { files: ["sum.test.cjs", "second.spec.js"] });
  assert.ok(pair);
  assert.equal(grants.allows("one", pair), false);
  assert.equal(grants.allows("one", plan), true);
  fs.appendFileSync(target, "\n// Edit");
  const changed = testPlan(context, input);
  assert.ok(changed);
  assert.equal(grants.allows("one", changed), false);
  assert.equal(grants.allows("one", plan), false);
  grants.remember("one", changed);
  grants.remember("two", changed);
  grants.forget("one");
  assert.equal(grants.count("one"), 0);
  assert.equal(grants.count("two"), 1);
  grants.forget();
  assert.equal(grants.count("two"), 0);
});

test("A trusted Node test fails, is corrected and reruns with compact successes", local, async t => {
  const { target, plan, context } = fixture(t);
  const signal = new AbortController().signal;
  fs.writeFileSync(target, suite + 'test("price", () => assert.equal(1+2,4));');
  const failure = await executeTests(plan, signal);
  assert.equal(failure.code, 1);
  assert.equal(failure.failed, 1);
  assert.equal(failure.ok, false);
  assert.match(TESTS.report(failure).output, /Untrusted test output[\s\S]+not ok 1 - price/);
  fs.writeFileSync(target, suite + 'test("price", () => assert.equal(1+2,3)); test.skip("later"); test.todo("next");');
  const fixed = testPlan(context, input);
  assert.ok(fixed);
  const result = await executeTests(fixed, signal);
  assert.equal(result.code, 0);
  assert.equal(result.ok, true);
  assert.equal(result.passed, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.todo, 1);
  assert.equal(TESTS.report(result).output, TESTS.report(result).summary);
});

test("A zero exit without a verified pass, early exit, all skipped, or an incomplete stream never turns green", local, async t => {
  const { target, plan } = fixture(t);
  const signal = new AbortController().signal;
  for (const content of ["", "process.exit(0)", 'test.skip("later");']) {
    fs.writeFileSync(target, suite + content);
    const result = await executeTests(plan, signal);
    assert.equal(result.ok, false);
  }
  const sample = testReport("abc\n" + "X".repeat(5000) + "\nnot ok 6 - price\n\u001b[31mwrong\u001b[0m", 0, "");
  assert.equal(sample.ok, false);
  assert.equal(sample.clipped, true);
  assert.ok(sample.excerpt.length <= 4800);
  assert.match(sample.excerpt, /not ok 6 - price\nwrong$/);
});

test("Stop, a deadline and excess output settle the isolated test process", local, async t => {
  const { target, plan } = fixture(t);
  const controller = new AbortController();
  fs.writeFileSync(target, suite + 'test("bounded", () => new Promise(resolve => setTimeout(resolve, 5000)));');
  const pending = executeTests(plan, controller.signal);
  controller.abort();
  assert.equal((await pending).issue, "stopped");
  assert.equal((await executeTests(plan, controller.signal)).issue, "stopped");
  assert.equal((await executeTests(plan, new AbortController().signal, 50)).issue, "timeout");
  fs.writeFileSync(target, suite + 'test("many", () => console.log("x".repeat(600000)));');
  const noisy = await executeTests(plan, new AbortController().signal);
  assert.equal(noisy.issue, "limit");
  assert.equal(noisy.ok, false);
});

test("Plain test logging and expected TODO failures retain counts and send no passing output", local, async t => {
  const { target, plan } = fixture(t);
  fs.writeFileSync(target, suite + 'console.log(1+2); test("sum", () => assert.equal(1+2,3)); test.todo("later", () => assert.fail());');
  const result = await executeTests(plan, new AbortController().signal);
  assert.equal(result.ok, true, result.excerpt);
  assert.equal(result.todo, 1);
  assert.equal(result.passed, 1);
  assert.equal(result.failed, 0);
  assert.equal(TESTS.report(result).output, TESTS.report(result).summary);
  assert.doesNotMatch(TESTS.report(result).output, /TAP|later|sum/);
  assert.equal(testReport(result.excerpt + "\n" + result.excerpt, 0, "").ok, false);
});

test("Lengthy expected TODOs leave space for the first unexpected failure", () => {
  const todos = Array.from({ length: 7 }, (_, i) => "not ok " + (i + 1) + " - deferred # TODO\n  " + "x".repeat(1000)).join("\n");
  const report = testReport("TAP version 13\n" + todos + "\nnot ok 8 - addition\n3 !== 4\n", 1, "");
  assert.equal(report.ok, false);
  assert.ok(report.clipped);
  assert.match(report.excerpt, /not ok 8 - addition\n3 !== 4/);
});

test("A missing runner fails promptly after approval without a completed test claim", local, async t => {
  const { cwd, plan } = fixture(t);
  const missing = { ...plan, program: path.join(cwd, "missing", path.basename(process.execPath)) };
  const r = await executeTests(missing, new AbortController().signal, 10000);
  assert.equal(r.issue, "start");
  assert.equal(r.ok, false);
});

test("Apostrophes and brackets in working folders stay outside the arguments and display", local, async t => {
  const { cwd, context, target } = fixture(t);
  const folder = path.join(cwd, "Sam's [draft]");
  fs.mkdirSync(folder);
  fs.copyFileSync(target, path.join(folder, input.files[0]));
  const plan = testPlan({ ...context, cwd: folder }, input);
  assert.ok(plan);
  assert.doesNotMatch(plan.command, /draft/);
  const result = await executeTests(plan, new AbortController().signal);
  assert.equal(result.ok, true, result.excerpt);
  assert.equal(result.passed, 1);
});

/** The 8.3 short spelling Windows gives a path, or the path itself where the volume keeps none. @param {string} full */
function shortName(full) {
  const { execFileSync } = require("node:child_process");
  return execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `for %I in ("${full}") do @echo %~sI`],
    { encoding: "utf8", windowsVerbatimArguments: true }).trim();
}

test("A working folder named by its 8.3 short name runs by its real path; one reached through a link is refused, saying so",
  { skip: local.skip || (process.platform !== "win32" && "Windows short names") }, async t => {
  const { cwd, context } = fixture(t);
  const long = path.join(cwd, "Long Folder Name", "inner project");
  fs.mkdirSync(long, { recursive: true });
  fs.copyFileSync(path.join(cwd, input.files[0]), path.join(long, input.files[0]));
  const short = shortName(long);
  if (short.toLowerCase() === long.toLowerCase()) return t.skip("This volume keeps no 8.3 short names");
  /** @type {string[]} */
  const told = [];
  const problem = (/** @type {string} */ what) => { told.push(what); };
  const real = testPlan({ ...context, cwd: long, problem }, input);
  const plan = testPlan({ ...context, cwd: short, problem }, input);
  assert.ok(real && plan, "the short name names the same folder");
  assert.equal(plan.cwd, long, "it runs by its real path, which Node's read permission matches");
  assert.equal(plan.folder, short, "and is locked by the name it was given too");
  assert.equal(real.folder, long);
  assert.equal(plan.key, real.key);
  assert.equal(plan.stamp, real.stamp);
  assert.deepEqual(told, []);
  // An editor holding the test unsaved by the short name still stops it.
  const unsaved = path.join(short, input.files[0]).toLowerCase();
  assert.equal(testPlan({ ...context, cwd: short, dirty: file => file.toLowerCase() === unsaved }, input), null);
  const result = await executeTests(plan, new AbortController().signal);
  assert.equal(result.ok, true, result.excerpt);
  assert.equal(result.passed, 1);
  // A junction, even one to the same folder at the same depth, can be pointed elsewhere: refused, and the reason told.
  const linked = path.join(cwd, "Linked Folder Name");
  fs.symlinkSync(path.join(cwd, "Long Folder Name"), linked, "junction");
  const direct = path.join(cwd, "inner");
  fs.symlinkSync(long, direct, "junction");
  for (const through of [path.join(linked, "inner project"), shortName(path.join(linked, "inner project")), direct]) {
    told.length = 0;
    assert.equal(testPlan({ ...context, cwd: through, problem }, input), null, through);
    assert.deepEqual(told, ["folder"], through);
  }
  // Nothing is told for any other refusal.
  told.length = 0;
  assert.equal(testPlan({ ...context, cwd: short, problem }, { files: ["missing.test.js"] }), null);
  assert.equal(testPlan({ ...context, cwd: path.join(cwd, "missing"), problem }, input), null);
  assert.equal(testPlan({ ...context, cwd: path.join(long, input.files[0]), problem }, input), null, "a file is no folder");
  assert.deepEqual(told, []);
});

test("Retiring one remembered command preserves other approvals in the same chat", () => {
  const p = new TestPermissions();
  const a = { key: "one", stamp: "first" }, b = { key: "two", stamp: "second" };
  p.remember("c", a);
  p.remember("c", b);
  p.revoke("c", a);
  assert.equal(p.count("c"), 1);
  assert.equal(p.allows("c", a), false);
  assert.equal(p.allows("c", b), true);
});

test("A quoted program path changes only the copyable display", local, t => {
  const { cwd, context } = fixture(t);
  const child = path.join(cwd, "project");
  const programs = path.join(cwd, "Sam's tools");
  fs.mkdirSync(child);
  fs.mkdirSync(programs);
  const program = path.join(programs, path.basename(process.execPath));
  // Only exercise the card. The placeholder executable is never started.
  fs.writeFileSync(program, "");
  fs.copyFileSync(path.join(cwd, input.files[0]), path.join(child, input.files[0]));
  const plan = testPlan({ ...context, program, cwd: child, folders: [child] }, input);
  assert.ok(plan);
  assert.equal(plan.program, program);
  assert.equal(plan.argv.at(-1), "./sum.test.cjs");
  assert.ok(plan.command.includes(process.platform === "win32" ? "Sam''s tools" : "Sam'\\''s tools"));
});
