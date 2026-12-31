// @ts-check
"use strict";
/**
 * General workspace command runner tests: PowerShell execution, exit codes (native, cmdlet, parse error, explicit exit),
 * pipelines, redirects, chaining, .cmd/.bat shims, environment preservation, cwd validation, output truncation (24k),
 * timeout/Stop process-tree termination, and trustedProgram lookup for git.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const {
  validCommand, commandPlan, executeCommand, resolveWorkspaceCwd, trustedProgram, normalizeExplanation,
  DEFAULT_TIMEOUT_S, MIN_TIMEOUT_S, MAX_TIMEOUT_S, MAX_EXPLANATION_CHARS, MAX_EXPLANATION_DISPLAY, MAX_EXCERPT,
} = require("../src/command-runner.js");

const win = process.platform === "win32";
const nodeExe = process.execPath;
const TRANSIENT_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/** @param {number | null | undefined} pid */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || /** @type {number} */ (pid) <= 0) return false;
  try {
    process.kill(/** @type {number} */ (pid), 0);
    return true;
  } catch (err) {
    return /** @type {any} */ (err)?.code === "EPERM";
  }
}

/**
 * Bounded async directory removal for transient Windows teardown handles (Node 24 `rmSync` can throw EPERM
 * in ~1 ms without sleeping). Retries only transient codes up to `deadlineMs`, and fails loudly with
 * actionable diagnostics if removal still fails at the deadline.
 * @param {string} target @param {{deadlineMs?: number, describe?: () => string}} [opts]
 */
async function removeDirBounded(target, opts = {}) {
  const deadlineMs = opts.deadlineMs ?? 2500;
  const startedAt = Date.now();
  let attempts = 0;
  let delay = 25;
  for (;;) {
    attempts++;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return { attempts, elapsedMs: Date.now() - startedAt };
    } catch (/** @type {any} */ err) {
      const elapsedMs = Date.now() - startedAt;
      const transient = err && TRANSIENT_RM_CODES.has(err.code);
      if (!transient || elapsedMs >= deadlineMs) {
        const extra = typeof opts.describe === "function" ? opts.describe() : "";
        const msg = `Fixture cleanup failed (${err?.code || "ERR"} ${err?.syscall || "rm"} ${err?.path || target}) after ${attempts} attempt(s) in ${elapsedMs} ms${extra ? " | " + extra : ""}`;
        throw new Error(msg, { cause: err });
      }
      await new Promise(r => setTimeout(r, Math.min(delay, Math.max(10, deadlineMs - elapsedMs))));
      delay = Math.min(200, delay + 25);
    }
  }
}

/** @param {any} t @param {Record<string, string>} [files] @param {{describe?: () => string}} [opts] */
function fixture(t, files = {}, opts = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-cmd-"));
  const root = path.join(top, "workspace");
  const outside = path.join(top, "outside");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  t.after(() => removeDirBounded(top, { describe: opts.describe }));
  return { top, root, outside };
}

test("validCommand validates command, optional explanation, cwd, and timeout_seconds", () => {
  assert.equal(validCommand({ command: "npm test" }), true);
  assert.equal(validCommand({ command: "Get-Date", explanation: "Show your PC's current local date and time." }), true);
  assert.equal(validCommand({ command: "Get-Date", explanation: "" }), true);
  assert.equal(validCommand({ command: "Get-Date", explanation: "Line one\nLine two\twith spaces" }), true);
  assert.equal(validCommand({ command: "echo hi | findstr hi", cwd: "sub", timeout_seconds: 30 }), true);
  assert.equal(validCommand({ command: "Write-Output 'line1'\nWrite-Output 'line2'" }), true);
  for (const bad of [
    null, [], {}, { command: "" }, { command: "   " }, { command: 42 },
    { command: "echo hi", extra: true }, { command: "echo hi", cwd: 123 },
    { command: "echo hi", explanation: 123 }, { command: "echo hi", explanation: null },
    { command: "echo hi", explanation: "a\x00b" }, { command: "echo hi", explanation: "x".repeat(MAX_EXPLANATION_CHARS + 1) },
    { command: "echo hi", timeout_seconds: 0 }, { command: "echo hi", timeout_seconds: -5 },
    { command: "echo hi", timeout_seconds: "30" }, { command: "a\x00b" },
    { program: "npm", args: ["test"] },
  ]) {
    assert.equal(validCommand(bad), false, JSON.stringify(bad));
  }
  assert.equal(normalizeExplanation("  Show   your PC's\n\tcurrent\u202e local date and time.  "), "Show your PC's current local date and time.");
  assert.equal(normalizeExplanation("   \n\t\u202e  "), "");
  assert.equal(normalizeExplanation(undefined), "");
  const capped = normalizeExplanation("a".repeat(MAX_EXPLANATION_DISPLAY + 40));
  assert.equal(capped.length, MAX_EXPLANATION_DISPLAY);
  assert.ok(capped.endsWith("…"));
});

test("commandPlan resolves cwd inside workspace, rejects escapes, clamps timeout, and normalizes remember keys", t => {
  const { root, outside } = fixture(t, { "sub/a.txt": "hi\n" });
  const link = path.join(root, "escape");
  fs.symlinkSync(outside, link, win ? "junction" : "dir");

  const base = commandPlan({ cwd: root, binding: "chat-1" }, { command: "  echo hi  ", explanation: "Print a short greeting.\n" });
  assert.ok(base);
  assert.equal(base.command, "echo hi");
  assert.equal(base.explanation, "Print a short greeting.");
  assert.equal(base.cwd, root);
  assert.equal(base.repeatable, true);
  assert.equal(base.timeoutSeconds, DEFAULT_TIMEOUT_S);

  const same = commandPlan({ cwd: root, binding: "chat-1" }, { command: "echo hi\r\n" });
  assert.ok(same);
  assert.equal(same.explanation, "");
  assert.equal(same.key, base.key, "remember key ignores explanation wording or absence");
  assert.equal(same.stamp, base.stamp);

  const sub = commandPlan({ cwd: root, binding: "chat-1" }, { command: "echo hi", cwd: "sub", timeout_seconds: 2 });
  assert.ok(sub);
  assert.equal(sub.cwd, path.join(root, "sub"));
  assert.equal(sub.timeoutSeconds, MIN_TIMEOUT_S);
  assert.notEqual(sub.key, base.key);

  const clampedHigh = commandPlan({ cwd: root, binding: "chat-1" }, { command: "echo hi", timeout_seconds: 9999 });
  assert.equal(clampedHigh?.timeoutSeconds, MAX_TIMEOUT_S);

  const problems = /** @type {[string, string][]} */ ([]);
  assert.equal(commandPlan({ cwd: root, binding: "chat-1" }, { command: "echo hi", cwd: "../outside" }, (c, d = "") => problems.push([c, d])), null);
  assert.equal(commandPlan({ cwd: root, binding: "chat-1" }, { command: "echo hi", cwd: "escape" }, (c, d = "") => problems.push([c, d])), null);
  assert.equal(commandPlan({ cwd: root, binding: "chat-1" }, { command: "echo hi", cwd: "missing" }, (c, d = "") => problems.push([c, d])), null);
  assert.deepEqual(problems.map(([c]) => c), ["folder", "folder", "folder"]);
  assert.match(problems[0][1], /outside/i);
  assert.match(problems[1][1], /outside the working folder/i);
  assert.match(problems[1][1], /escape/);
  assert.ok(!problems[1][1].toLowerCase().includes(outside.toLowerCase()), "must not echo external junction destination");
  assert.match(problems[2][1], /does not exist/i);

  // Confirm a junction pointing to a distinctly named external target never leaks that external target name in detail.
  const secretTarget = path.join(path.dirname(outside), "external-target-name");
  fs.mkdirSync(secretTarget, { recursive: true });
  const secretLink = path.join(root, "secret-link");
  fs.symlinkSync(secretTarget, secretLink, win ? "junction" : "dir");
  let secretDetail = "";
  assert.equal(commandPlan({ cwd: root, binding: "chat-1" }, { command: "echo hi", cwd: "secret-link" }, (_c, d = "") => { secretDetail = d; }), null);
  assert.match(secretDetail, /outside the working folder/i);
  assert.match(secretDetail, /secret-link/);
  assert.ok(!secretDetail.toLowerCase().includes("external-target-name"), "external junction destination leaked: " + secretDetail);
});

test("PowerShell execution reports accurate exit codes, UTF-8 output without CLIXML, pipelines, chaining, and .cmd shims", { skip: !win && "Windows PowerShell check" }, async t => {
  const { root } = fixture(t, {
    "ok.cjs": 'console.log("café ✔ " + process.env.SOLDER_CUSTOM_VAR + " " + process.env.HTTP_PROXY);\n',
    "fail.cjs": 'console.error("boom"); process.exit(3);\n',
    "shim.cmd": "@echo off\r\necho from-shim %1\r\nexit /b %2\r\n",
  });
  const env = { ...process.env, SOLDER_CUSTOM_VAR: "preserved", HTTP_PROXY: "http://proxy.invalid:8080" };
  const run = async (/** @type {string} */ command) => {
    const plan = commandPlan({ cwd: root, binding: "b", env }, { command });
    assert.ok(plan, command);
    return executeCommand(plan, new AbortController().signal, 15_000);
  };

  // Native executable success + UTF-8 + full env preservation
  const rOk = await run(`& '${nodeExe}' ok.cjs`);
  assert.equal(rOk.code, 0);
  assert.equal(rOk.issue, "");
  assert.match(rOk.excerpt, /café ✔ preserved http:\/\/proxy\.invalid:8080/);
  assert.ok(!rOk.excerpt.includes("CLIXML"));

  // Native executable non-zero exit code
  const rFail = await run(`& '${nodeExe}' fail.cjs`);
  assert.equal(rFail.code, 3);
  assert.equal(rFail.issue, "");
  assert.match(rFail.excerpt, /boom/);

  // PowerShell cmdlet success + pipeline formatting preserved
  const rPipe = await run('Write-Output "a`nb`nc" | Measure-Object -Line');
  assert.equal(rPipe.code, 0);
  assert.match(rPipe.excerpt, /\b3\b/);
  assert.ok(!rPipe.excerpt.includes("CLIXML"));

  // PowerShell cmdlet non-terminating error -> exit 1
  const rCmdletErr = await run("Get-Item __does_not_exist_xyz__");
  assert.equal(rCmdletErr.code, 1);
  assert.match(rCmdletErr.excerpt, /Cannot find path/i);
  assert.ok(!rCmdletErr.excerpt.includes("CLIXML"));

  // PowerShell parse/syntax error -> exit 1
  const rParse = await run("if (");
  assert.equal(rParse.code, 1);
  assert.ok(!rParse.excerpt.includes("CLIXML"));

  // Explicit exit code
  const rExit = await run("exit 7");
  assert.equal(rExit.code, 7);

  // Chaining with ';' and redirect
  const rChain = await run(`Write-Output "written" > out.txt; Get-Content out.txt`);
  assert.equal(rChain.code, 0);
  assert.equal(rChain.excerpt, "written");

  // .cmd shim execution with exit code propagation
  const rShimOk = await run(".\\shim.cmd hello 0");
  assert.equal(rShimOk.code, 0);
  assert.equal(rShimOk.excerpt, "from-shim hello");
  const rShimFail = await run(".\\shim.cmd nope 5");
  assert.equal(rShimFail.code, 5);
  assert.equal(rShimFail.excerpt, "from-shim nope");
});

test("Long failing output keeps up to 24,000 chars including start, first failure line, and tail", async t => {
  const { root } = fixture(t, {
    "noisy.cjs": [
      'console.log("TAP version 13");',
      'for (let i = 1; i <= 3000; i++) console.log("ok " + i + " - passing check " + i + " padding padding");',
      'console.log("not ok 3001 - broken invoice math");',
      'console.log("  expected 10, got 4");',
      'for (let i = 3002; i <= 6000; i++) console.log("ok " + i + " - passing check " + i + " padding padding");',
      'console.log("# fail 1");',
      'process.exit(1);',
    ].join("\n"),
  });
  const cmd = win ? `& '${nodeExe}' noisy.cjs` : `"${nodeExe}" noisy.cjs`;
  const plan = commandPlan({ cwd: root, binding: "b" }, { command: cmd });
  assert.ok(plan);
  const result = await executeCommand(plan, new AbortController().signal, 20_000);
  assert.equal(result.code, 1);
  assert.equal(result.clipped, true);
  assert.ok(result.excerpt.length <= MAX_EXCERPT);
  assert.ok(result.excerpt.length > 10_000, "uses the expanded 24k excerpt budget");
  assert.match(result.excerpt, /^TAP version 13/);
  assert.match(result.excerpt, /not ok 3001 - broken invoice math/);
  assert.match(result.excerpt, /# fail 1$/);
});

test("Timeout and AbortSignal stop the process tree cleanly without hanging", async t => {
  const diag = {
    abort: /** @type {any} */ ({ pid: null, started: false, startupMs: null, elapsedMs: null, issue: "", detached: false, aliveOnReturn: false, aliveAfterWait: false, settleExtraMs: 0 }),
    timeout: /** @type {any} */ ({ pid: null, started: false, startupMs: null, timeoutMs: null, elapsedMs: null, issue: "", detached: false, aliveOnReturn: false, aliveAfterWait: false, settleExtraMs: 0 }),
  };
  const snapshot = () => JSON.stringify({
    ...diag,
    abortAliveNow: isPidAlive(diag.abort.pid),
    timeoutAliveNow: isPidAlive(diag.timeout.pid),
  });
  const { root } = fixture(t, {
    "sleep.cjs": [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const out = path.join(__dirname, process.argv[2]);',
      'const tmp = out + ".tmp";',
      'fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, token: process.argv[3] }));',
      'fs.renameSync(tmp, out);',
      'console.log("started:" + process.pid + ":" + process.argv[3]);',
      'setTimeout(() => {}, 60000);',
    ].join("\n"),
  }, { describe: snapshot });

  /** @param {string} pidFile @param {string} token */
  const readPidRecord = (pidFile, token) => {
    try {
      const rec = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      return rec && rec.token === token && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
    } catch { return null; }
  };
  /** @param {number | null} pid @param {any} leg */
  const checkExit = async (pid, leg) => {
    leg.aliveOnReturn = isPidAlive(pid);
    if (!leg.aliveOnReturn) {
      leg.aliveAfterWait = false;
      leg.settleExtraMs = 0;
      return;
    }
    const waitStart = Date.now();
    while (isPidAlive(pid) && Date.now() - waitStart < 400) {
      await new Promise(r => setTimeout(r, 25));
    }
    leg.settleExtraMs = Date.now() - waitStart;
    leg.aliveAfterWait = isPidAlive(pid);
  };
  /** @param {string} name @param {string} token */
  const planFor = (name, token) => {
    const cmd = win ? `& '${nodeExe}' sleep.cjs ${name} ${token}` : `"${nodeExe}" sleep.cjs ${name} ${token}`;
    const p = commandPlan({ cwd: root, binding: "b" }, { command: cmd });
    assert.ok(p);
    return p;
  };

  /** @type {number[]} */
  const trackedPids = [];
  try {
    // 1. AbortSignal leg: wait until the child sleeper proves startup, then abort and verify tree termination.
    const abortFile = path.join(root, "abort.pid");
    const abortToken = "abort-leg";
    const abortPlan = planFor("abort.pid", abortToken);
    const controller = new AbortController();
    const abortStart = Date.now();
    const abortPending = executeCommand(abortPlan, controller.signal, 15_000);
    while (Date.now() - abortStart < 8000) {
      const pid = readPidRecord(abortFile, abortToken);
      if (pid) {
        diag.abort.pid = pid;
        diag.abort.started = true;
        diag.abort.startupMs = Date.now() - abortStart;
        trackedPids.push(pid);
        break;
      }
      await new Promise(r => setTimeout(r, 15));
    }
    controller.abort();
    const stopped = await abortPending;
    diag.abort.elapsedMs = Date.now() - abortStart;
    diag.abort.issue = stopped.issue;
    diag.abort.detached = Boolean(/** @type {any} */ (stopped).detached);
    await checkExit(diag.abort.pid, diag.abort);

    // 2. Timeout leg: choose a bounded timeout scaled to observed startup so the sleeper starts before timeout fires.
    const timeoutFile = path.join(root, "timeout.pid");
    const timeoutToken = "timeout-leg";
    const timeoutPlan = planFor("timeout.pid", timeoutToken);
    const timeoutMs = Math.max(800, Math.min(4000, Math.ceil((diag.abort.startupMs || 350) * 3 + 500)));
    diag.timeout.timeoutMs = timeoutMs;
    const timeoutStart = Date.now();
    let timeoutDone = false;
    const timeoutPending = executeCommand(timeoutPlan, new AbortController().signal, timeoutMs).finally(() => { timeoutDone = true; });
    while (!timeoutDone && Date.now() - timeoutStart < timeoutMs + 2000) {
      const pid = readPidRecord(timeoutFile, timeoutToken);
      if (pid) {
        diag.timeout.pid = pid;
        diag.timeout.started = true;
        diag.timeout.startupMs = Date.now() - timeoutStart;
        trackedPids.push(pid);
        break;
      }
      await new Promise(r => setTimeout(r, 15));
    }
    const timedOut = await timeoutPending;
    diag.timeout.elapsedMs = Date.now() - timeoutStart;
    diag.timeout.issue = timedOut.issue;
    diag.timeout.detached = Boolean(/** @type {any} */ (timedOut).detached);
    if (!diag.timeout.pid) {
      const latePid = readPidRecord(timeoutFile, timeoutToken);
      if (latePid) { diag.timeout.pid = latePid; diag.timeout.started = true; trackedPids.push(latePid); }
    }
    await checkExit(diag.timeout.pid, diag.timeout);

    // Assert both legs started distinct children and terminated them cleanly without detached survivors.
    assert.equal(stopped.code, null, snapshot());
    assert.equal(stopped.issue, "stopped", snapshot());
    assert.equal(diag.abort.detached, false, snapshot());
    assert.ok(diag.abort.started && diag.abort.pid && diag.abort.pid !== process.pid, "abort sleeper did not start: " + snapshot());
    assert.equal(diag.abort.aliveAfterWait, false, "abort sleeper PID survived teardown: " + snapshot());

    assert.equal(timedOut.code, null, snapshot());
    assert.equal(timedOut.issue, "timeout", snapshot());
    assert.equal(diag.timeout.detached, false, snapshot());
    assert.ok(diag.timeout.started && diag.timeout.pid && diag.timeout.pid !== process.pid, "timeout sleeper did not start: " + snapshot());
    assert.notEqual(diag.timeout.pid, diag.abort.pid, "each leg must start its own child process: " + snapshot());
    assert.equal(diag.timeout.aliveAfterWait, false, "timeout sleeper PID survived teardown: " + snapshot());
  } finally {
    // Scoped fallback: only terminate sleeper PIDs recorded by this test if a failure left one running.
    for (const pid of trackedPids) {
      if (isPidAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }
});

test("removeDirBounded recovers from transient Windows EPERM handles and fails loudly past deadline", { skip: !win && "Windows EPERM handle control" }, async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-rm-ctrl-"));
  const heldDir = path.join(top, "held");
  fs.mkdirSync(heldDir, { recursive: true });
  const holder = spawn(nodeExe, ["-e", "setTimeout(() => {}, 10000);"], { cwd: heldDir, stdio: "ignore", windowsHide: true });
  try {
    // Wait briefly so the synthetic holder holds heldDir as its current directory.
    await new Promise(r => setTimeout(r, 150));
    // Short deadline while handle is still held must fail loudly (never silently swallow EPERM).
    await assert.rejects(
      () => removeDirBounded(top, { deadlineMs: 120, describe: () => `holderPid=${holder.pid}` }),
      (/** @type {any} */ err) => /Fixture cleanup failed \((?:EPERM|EBUSY) /.test(err?.message || "") && String(err?.message || "").includes(`holderPid=${holder.pid}`),
    );
    // Releasing the handle shortly after cleanup starts allows bounded retry to finish cleanly.
    setTimeout(() => { try { holder.kill("SIGKILL"); } catch {} }, 120);
    const cleaned = await removeDirBounded(top, { deadlineMs: 2000 });
    assert.ok(cleaned.attempts >= 2, `expected transient retry before success (attempts=${cleaned.attempts})`);
    assert.equal(fs.existsSync(top), false);
  } finally {
    if (holder.pid && isPidAlive(holder.pid)) {
      try { holder.kill("SIGKILL"); } catch {}
    }
    if (fs.existsSync(top)) {
      try { await removeDirBounded(top, { deadlineMs: 2000 }); } catch {}
    }
  }
});

test("trustedProgram locates executables on PATH outside project folders", t => {
  const { root, outside } = fixture(t, { "bin/tool.exe": "", "bin/tool": "#!/bin/sh\n" });
  const ext = win ? ".exe" : "";
  const good = path.join(outside, "tool" + ext);
  fs.writeFileSync(good, win ? "" : "#!/bin/sh\n", { mode: 0o755 });
  const env = { [win ? "Path" : "PATH"]: [path.join(root, "bin"), outside].join(path.delimiter) };
  assert.equal(trustedProgram("tool", [root], env), good);
  assert.equal(trustedProgram("tool", [root, outside], env), "");
  assert.equal(trustedProgram("cmd", [root], env), "");
  assert.equal(trustedProgram("../tool", [root], env), "");
});

test("resolveWorkspaceCwd rejects UNC paths and network-pointing links before statSync or realpathSync", t => {
  const { root } = fixture(t, { "sub/a.txt": "ok\n" });
  const link = path.join(root, "netlink");
  fs.symlinkSync(path.join(root, "sub"), link, win ? "junction" : "dir");
  const realStat = fs.statSync, realRealpath = fs.realpathSync.native, realReadlink = fs.readlinkSync;
  t.mock.method(fs, "statSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
    assert.ok(!/^(?:\\\\|\/\/)/.test(String(p)) && !String(p).includes("netlink"), "must not stat network path: " + p);
    return realStat(p, opts);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
    assert.ok(!/^(?:\\\\|\/\/)/.test(String(p)) && !String(p).includes("netlink"), "must not realpath network path: " + p);
    return realRealpath(p);
  });
  t.mock.method(fs, "readlinkSync", (/** @type {any} */ p) =>
    path.resolve(String(p)).toLowerCase() === link.toLowerCase() ? "\\\\unreachable-host\\share\\dir" : realReadlink(p));

  for (const bad of ["\\\\unreachable-host\\share", "//unreachable-host/share", "\\\\?\\UNC\\unreachable-host\\share", "netlink"]) {
    const problems = /** @type {string[]} */ ([]);
    assert.equal(commandPlan({ cwd: root, binding: "b" }, { command: "echo hi", cwd: bad }, c => problems.push(c)), null, bad);
    assert.deepEqual(problems, ["folder"], bad);
  }

  // An unreadable child symlink (readlinkSync throws EPERM) strictly below root must also be rejected
  // before touching statSync or realpathSync.native on the link.
  t.mock.restoreAll();
  const unreadableLink = path.join(root, "unreadable-link");
  fs.symlinkSync(path.join(root, "sub"), unreadableLink, win ? "junction" : "dir");
  let linkStatCalls = 0, linkRealpathCalls = 0;
  t.mock.method(fs, "statSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
    if (String(p).toLowerCase().includes("unreadable-link")) linkStatCalls++;
    return realStat(p, opts);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
    if (String(p).toLowerCase().includes("unreadable-link")) linkRealpathCalls++;
    return realRealpath(p);
  });
  t.mock.method(fs, "readlinkSync", (/** @type {any} */ p) => {
    if (path.resolve(String(p)).toLowerCase() === unreadableLink.toLowerCase()) {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    }
    return realReadlink(p);
  });
  assert.equal(resolveWorkspaceCwd(root, "unreadable-link"), null);
  assert.equal(linkStatCalls, 0, "must not call statSync on unreadable child symlink");
  assert.equal(linkRealpathCalls, 0, "must not call realpathSync.native on unreadable child symlink");
});

test("resolveWorkspaceCwd supports mapped network drives and direct UNC workspaces while blocking external shares before statSync", { skip: !win && "Windows mapped drive and UNC paths" }, t => {
  const dirStat = /** @type {any} */ ({ isDirectory: () => true, isSymbolicLink: () => false });
  const linkStat = /** @type {any} */ ({ isDirectory: () => false, isSymbolicLink: () => true });

  for (const uncPrefix of ["\\\\fileserver\\share", "\\\\?\\UNC\\fileserver\\share"]) {
    t.mock.restoreAll();
    const mappedRoot = "U:\\project";
    const mappedSub = "U:\\project\\sub";
    const mappedLink = "U:\\project\\netlink";
    const mappedOutside = "U:\\outside";
    const realRootUnc = uncPrefix + "\\project";
    const realSubUnc = uncPrefix + "\\project\\sub";
    const realOutsideUnc = uncPrefix + "\\outside";
    const norm = (/** @type {string} */ p) => path.resolve(String(p)).toLowerCase();

    t.mock.method(fs, "lstatSync", (/** @type {any} */ p) => {
      const k = norm(p);
      if (k === mappedLink.toLowerCase()) return linkStat;
      if (k === mappedRoot.toLowerCase() || k === mappedSub.toLowerCase() || k === mappedOutside.toLowerCase()) return dirStat;
      return undefined;
    });
    t.mock.method(fs, "readlinkSync", (/** @type {any} */ p) => {
      if (norm(p) === mappedLink.toLowerCase()) return "\\\\other\\share\\dir";
      throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    });
    t.mock.method(fs, "statSync", (/** @type {any} */ p) => {
      const s = String(p);
      assert.ok(!/^(?:\\\\|\/\/)/.test(s) && !s.toLowerCase().includes("netlink"), "must not stat external UNC or network link: " + s);
      const k = norm(s);
      if (k === mappedRoot.toLowerCase() || k === mappedSub.toLowerCase() || k === mappedOutside.toLowerCase()) return dirStat;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
      const s = String(p);
      assert.ok(!/^(?:\\\\|\/\/)/.test(s) && !s.toLowerCase().includes("netlink"), "must not realpath external UNC or network link: " + s);
      const k = norm(s);
      if (k === mappedRoot.toLowerCase()) return realRootUnc;
      if (k === mappedSub.toLowerCase()) return realSubUnc;
      if (k === mappedOutside.toLowerCase()) return realOutsideUnc;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const def = resolveWorkspaceCwd(mappedRoot, "");
    const dot = resolveWorkspaceCwd(mappedRoot, ".");
    const sub = resolveWorkspaceCwd(mappedRoot, "sub");
    assert.deepEqual(def, { cwd: mappedRoot, launchCwd: mappedRoot, realRoot: "\\\\fileserver\\share\\project", realCwd: "\\\\fileserver\\share\\project" });
    assert.deepEqual(dot, def);
    assert.deepEqual(sub, { cwd: mappedSub, launchCwd: mappedSub, realRoot: "\\\\fileserver\\share\\project", realCwd: "\\\\fileserver\\share\\project\\sub" });

    const pDef = commandPlan({ cwd: mappedRoot, binding: "b" }, { command: "get-date" });
    const pDot = commandPlan({ cwd: mappedRoot, binding: "b" }, { command: "get-date", cwd: "." });
    const pSub = commandPlan({ cwd: mappedRoot, binding: "b" }, { command: "get-date", cwd: "sub" });
    assert.ok(pDef && pDot && pSub);
    assert.equal(pDef.cwd, mappedRoot);
    assert.equal(pSub.cwd, mappedSub);
    assert.equal(pDef.key, pDot.key);
    assert.notEqual(pDef.key, pSub.key);

    for (const bad of ["\\\\other\\share", "\\\\fileserver\\other", "\\\\?\\UNC\\fileserver\\other", "netlink", "../outside"]) {
      assert.equal(resolveWorkspaceCwd(mappedRoot, bad), null, uncPrefix + " -> " + bad);
    }
  }

  // Direct UNC workspace: inside succeeds, external UNC or escaping link fails before statSync/realpathSync.
  t.mock.restoreAll();
  const uncRoot = "\\\\fileserver\\share\\project";
  const uncSub = "\\\\fileserver\\share\\project\\sub";
  const uncLink = "\\\\fileserver\\share\\project\\netlink";
  const normUnc = (/** @type {string} */ p) => path.resolve(String(p)).toLowerCase();

  t.mock.method(fs, "lstatSync", (/** @type {any} */ p) => {
    const k = normUnc(p);
    assert.ok(k === uncRoot.toLowerCase() || k.startsWith(uncRoot.toLowerCase() + "\\"), "must not lstat outside UNC root: " + p);
    if (k === uncLink.toLowerCase()) return linkStat;
    if (k === uncRoot.toLowerCase() || k === uncSub.toLowerCase()) return dirStat;
    return undefined;
  });
  t.mock.method(fs, "readlinkSync", (/** @type {any} */ p) => {
    if (normUnc(p) === uncLink.toLowerCase()) return "\\\\other\\share\\dir";
    throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
  });
  t.mock.method(fs, "statSync", (/** @type {any} */ p) => {
    const k = normUnc(p);
    assert.ok((k === uncRoot.toLowerCase() || k === uncSub.toLowerCase()), "must not stat external share: " + p);
    return dirStat;
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
    const k = normUnc(p);
    assert.ok((k === uncRoot.toLowerCase() || k === uncSub.toLowerCase()), "must not realpath external share: " + p);
    return k === uncRoot.toLowerCase() ? uncRoot : uncSub;
  });

  assert.deepEqual(resolveWorkspaceCwd(uncRoot, ""), { cwd: uncRoot, launchCwd: uncRoot, realRoot: uncRoot, realCwd: uncRoot });
  assert.deepEqual(resolveWorkspaceCwd(uncRoot, "sub"), { cwd: uncSub, launchCwd: uncSub, realRoot: uncRoot, realCwd: uncSub });
  assert.deepEqual(resolveWorkspaceCwd(uncRoot, uncSub), { cwd: uncSub, launchCwd: uncSub, realRoot: uncRoot, realCwd: uncSub });
  for (const bad of ["\\\\fileserver\\other", "\\\\other\\share", "../other", "netlink"]) {
    assert.equal(resolveWorkspaceCwd(uncRoot, bad), null, "direct UNC -> " + bad);
  }
});

test("resolveWorkspaceCwd trusts mapped drives with DFS reparse points and realpathSync driver quirks", { skip: !win && "Windows mapped drive and DFS paths" }, t => {
  const dirStat = /** @type {any} */ ({ isDirectory: () => true, isSymbolicLink: () => false });
  const linkStat = /** @type {any} */ ({ isDirectory: () => false, isSymbolicLink: () => true });
  const wsRoot = "U:\\scripts";
  const chatRoot = "U:\\scripts\\Projects\\Sample-App";
  const chatSub = "U:\\scripts\\Projects\\Sample-App\\tools";
  const norm = (/** @type {string} */ p) => path.resolve(String(p)).toLowerCase();
  const knownDirs = new Set([wsRoot, chatRoot, chatSub].map(norm));

  // 1) realpathSync.native throws (EPERM / EINVAL / UNKNOWN) AND ancestor U:\scripts is a DFS reparse point.
  for (const code of ["EPERM", "EINVAL", "UNKNOWN"]) {
    t.mock.restoreAll();
    t.mock.method(fs, "lstatSync", (/** @type {any} */ p) => {
      const k = norm(p);
      if (k === norm(wsRoot)) return linkStat;
      if (knownDirs.has(k)) return dirStat;
      return undefined;
    });
    t.mock.method(fs, "readlinkSync", (/** @type {any} */ p) => {
      if (norm(p) === norm(wsRoot)) return "\\\\dfs.example\\namespace\\scripts";
      throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    });
    t.mock.method(fs, "statSync", (/** @type {any} */ p) => {
      const k = norm(p);
      assert.ok(!/^(?:\\\\|\/\/)/.test(String(p)), "must not stat external UNC: " + p);
      if (knownDirs.has(k)) return dirStat;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    t.mock.method(fs.realpathSync, "native", () => {
      throw Object.assign(new Error(code), { code });
    });

    assert.deepEqual(resolveWorkspaceCwd(chatRoot, "", { workspaceRoot: wsRoot }), {
      cwd: chatRoot, launchCwd: chatRoot, realRoot: chatRoot, realCwd: chatRoot,
    }, code + " default");
    assert.deepEqual(resolveWorkspaceCwd(chatRoot, ".", { workspaceRoot: wsRoot }), {
      cwd: chatRoot, launchCwd: chatRoot, realRoot: chatRoot, realCwd: chatRoot,
    }, code + " dot");
    assert.deepEqual(resolveWorkspaceCwd(chatRoot, "tools", { workspaceRoot: wsRoot }), {
      cwd: chatSub, launchCwd: chatSub, realRoot: chatRoot, realCwd: chatSub,
    }, code + " sub");
    // Double-relative cwd (mixed case) resolves cleanly to chatRoot or inside it, never sibling folders.
    assert.deepEqual(resolveWorkspaceCwd(chatRoot, "projects/sample-app", { workspaceRoot: wsRoot }), {
      cwd: chatRoot, launchCwd: chatRoot, realRoot: chatRoot, realCwd: chatRoot,
    }, code + " repeated prefix");
    assert.deepEqual(resolveWorkspaceCwd(chatRoot, "Projects/Sample-App/tools", { workspaceRoot: wsRoot }), {
      cwd: chatSub, launchCwd: chatSub, realRoot: chatRoot, realCwd: chatSub,
    }, code + " repeated prefix sub");
    assert.equal(resolveWorkspaceCwd(chatRoot, "Other-Project", { workspaceRoot: wsRoot }), null, code + " sibling blocked");
    assert.equal(resolveWorkspaceCwd(chatRoot, "\\\\other\\share", { workspaceRoot: wsRoot }), null, code + " external UNC blocked");
  }

  // 2) realpathSync.native returns kernel/volume prefixes (\Device\Mup\... or \\?\Volume{...}\...).
  for (const odd of ["\\Device\\Mup\\fileserver\\share\\scripts\\projects\\sample-app", "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\scripts\\projects\\sample-app"]) {
    t.mock.restoreAll();
    t.mock.method(fs, "lstatSync", (/** @type {any} */ p) => knownDirs.has(norm(p)) ? dirStat : undefined);
    t.mock.method(fs, "statSync", (/** @type {any} */ p) => {
      if (knownDirs.has(norm(p))) return dirStat;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    t.mock.method(fs.realpathSync, "native", () => odd);

    assert.deepEqual(resolveWorkspaceCwd(chatRoot, "", { workspaceRoot: wsRoot }), {
      cwd: chatRoot, launchCwd: chatRoot, realRoot: chatRoot, realCwd: chatRoot,
    }, odd);
    assert.deepEqual(resolveWorkspaceCwd(chatRoot, "tools", { workspaceRoot: wsRoot }), {
      cwd: chatSub, launchCwd: chatSub, realRoot: chatRoot, realCwd: chatSub,
    }, odd + " sub");
  }
});

test("Stop while a detached background child holds stdout open after shell exit flags detached=true", async t => {
  const { root } = fixture(t, {
    "spawn-detached.cjs": [
      'const { spawn } = require("node:child_process");',
      'const os = require("node:os");',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const child = spawn(process.execPath, ["-e", "console.log(\'bg-ready\'); setTimeout(() => {}, 10000);"], { cwd: os.tmpdir(), detached: true, stdio: ["ignore", 1, 2], windowsHide: true });',
      'fs.writeFileSync(path.join(__dirname, "bg.pid"), String(child.pid));',
      'child.unref();',
      'process.exit(0);',
    ].join("\n"),
  });
  t.after(() => {
    try {
      const pid = Number(fs.readFileSync(path.join(root, "bg.pid"), "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid);
    } catch {}
  });
  const cmd = win ? `& '${nodeExe}' spawn-detached.cjs` : `"${nodeExe}" spawn-detached.cjs`;
  const plan = commandPlan({ cwd: root, binding: "b" }, { command: cmd });
  assert.ok(plan);
  const controller = new AbortController();
  const pending = executeCommand(plan, controller.signal, 15_000);
  // Wait long enough for the shell to exit while the detached child still holds stdout open, then abort.
  setTimeout(() => controller.abort(), 900);
  const result = await pending;
  assert.equal(result.code, null);
  assert.equal(result.issue, "stopped");
  assert.equal(result.detached, true);
});

test("#12: Windows PowerShell 5.1 captures stdout and stderr without 2>&1 and never masks real pipeline failures", { skip: !win && "Windows only" }, async t => {
  const ps51 = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!fs.existsSync(ps51)) return;
  const { root } = fixture(t, {
    "emit.cjs": 'console.log("out-line"); console.error("err-line"); process.exit(Number(process.argv[2] || 0));\n',
    "stream.cjs": 'console.log("hit"); setTimeout(() => { console.error("late-stderr"); process.exit(0); }, 150);\n',
  });
  const runPs51 = async (/** @type {string} */ command) => {
    const plan = commandPlan({ cwd: root, binding: "ps51", env: { ...process.env, PATH: path.dirname(ps51) } }, { command });
    assert.ok(plan);
    assert.equal(path.basename(plan.program).toLowerCase(), "powershell.exe");
    return executeCommand(plan, new AbortController().signal, 15_000);
  };
  // Native stderr + exit 0 without 2>&1: reliable exit 0 and captures both stdout and stderr.
  const okBoth = await runPs51(`& '${nodeExe}' emit.cjs 0`);
  assert.equal(okBoth.code, 0);
  assert.match(okBoth.excerpt, /out-line/);
  assert.match(okBoth.excerpt, /err-line/);

  // Native stderr + exit 2 without 2>&1: preserves exit 2.
  const failNative = await runPs51(`& '${nodeExe}' emit.cjs 2`);
  assert.equal(failNative.code, 2);

  // Genuine PowerShell cmdlet error: exit 1.
  const cmdletFail = await runPs51("Get-Item 'does-not-exist-xyz'");
  assert.equal(cmdletFail.code, 1);

  // Counterexample CE1: deliberate 2>&1 streaming pipeline with a real PowerShell Write-Error must NOT be masked to exit 0.
  const pipeFail = await runPs51(`& '${nodeExe}' stream.cjs 2>&1 | ForEach-Object { if ($_ -eq 'hit') { Write-Error 'real-ps-fail' }; $_ }`);
  assert.equal(pipeFail.code, 1);

  // Deliberate file redirect is preserved verbatim (PS 5.1 `>` writes UTF-16LE).
  const redir = await runPs51(`& '${nodeExe}' emit.cjs 0 > out.txt`);
  assert.equal(redir.code, 0);
  const raw = fs.readFileSync(path.join(root, "out.txt"));
  const decoded = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString("utf16le") : raw.toString("utf8");
  assert.match(decoded, /out-line/);
});

test("0.13.2 B6/QW5: resolveWorkspaceCwd allows DFS EINVAL/ENOTSUP reparse points under mapped root and findShell caches PATH lookup", { skip: !win && "Windows only" }, t => {
  const dirStat = /** @type {any} */ ({ isDirectory: () => true, isSymbolicLink: () => false });
  const linkStat = /** @type {any} */ ({ isDirectory: () => false, isSymbolicLink: () => true });
  const mappedRoot = "U:\\VSCode_Scripts";
  const dfsSub = "U:\\VSCode_Scripts\\dfs-sub";
  const norm = (/** @type {string} */ p) => path.resolve(String(p)).toLowerCase();

  for (const code of ["EINVAL", "ENOTSUP"]) {
    t.mock.restoreAll();
    t.mock.method(fs, "lstatSync", (/** @type {any} */ p) => {
      const k = norm(p);
      if (k === norm(dfsSub)) return linkStat;
      if (k === norm(mappedRoot)) return dirStat;
      return undefined;
    });
    t.mock.method(fs, "readlinkSync", (/** @type {any} */ p) => {
      if (norm(p) === norm(dfsSub)) throw Object.assign(new Error(code), { code });
      throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    });
    t.mock.method(fs, "statSync", (/** @type {any} */ p) => {
      const k = norm(p);
      if (k === norm(mappedRoot) || k === norm(dfsSub)) return dirStat;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
      const k = norm(p);
      if (k === norm(mappedRoot)) return "\\\\dfs.example\\share\\VSCode_Scripts";
      if (k === norm(dfsSub)) return "\\\\dfs.example\\share\\VSCode_Scripts\\dfs-sub";
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const resolved = resolveWorkspaceCwd(mappedRoot, "dfs-sub");
    assert.ok(resolved, `${code} DFS reparse point strictly inside mapped root is allowed`);
    assert.equal(resolved.launchCwd, dfsSub);
  }
  t.mock.restoreAll();

  // QW5: findShell caches PATH lookup for identical (PATH, SystemRoot) across commandPlan calls
  const { root } = fixture(t, {});
  const env = { ...process.env, PATH: `C:\\nonexistent-cache-test-1;${process.env.PATH || ""}` };
  const first = commandPlan({ cwd: root, binding: "b", env }, { command: "echo 1" });
  assert.ok(first);
  const origStat = fs.statSync;
  let pathStatCalls = 0;
  t.mock.method(fs, "statSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
    if (String(p).toLowerCase().endsWith("pwsh.exe") || String(p).toLowerCase().endsWith("powershell.exe")) pathStatCalls++;
    return origStat(p, opts);
  });
  const second = commandPlan({ cwd: root, binding: "b", env }, { command: "echo 2" });
  assert.ok(second);
  assert.equal(second.program, first.program);
  assert.equal(pathStatCalls, 0, "second commandPlan reuses cached findShell result with 0 PATH statSync calls");
});
