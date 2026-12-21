// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Policy, parseRegFile, SETTINGS } = require("../src/policy.js");

const KEY = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Gremnar\\Solder";
/** UTF-16 text as reg.exe exports it: a multi-string as hex(7) bytes. @param {string[]} items */
const multi = (items) => [...Buffer.from(items.join("\0") + "\0\0", "utf16le")].map((b) => b.toString(16).padStart(2, "0")).join(",");

test("a .reg export: strings (escapes), dwords, multi-strings across lines; other keys and kinds left out", () => {
  const text = [
    "\uFEFFWindows Registry Editor Version 5.00",
    "",
    `[${KEY}]`,
    "\"Endpoint\"=\"https://gw.example.com/v1/chat/completions\"",
    "\"Rules\"=\"Use \\\"PowerShell 7\\\" syntax\\\\style.\"",
    "\"MaxRounds\"=dword:0000001e",
    `"DocsFolders"=hex(7):${multi(["\\\\share\\docs|The API", "C:\\Docs"]).replace(/(.{60},)/g, "$1\\\r\n  ")}`,
    "\"Blob\"=hex:01,02",
    "",
    `[${KEY}\\Sub]`,
    "\"Endpoint\"=\"https://not-this.example.com\"",
  ].join("\r\n");
  const values = parseRegFile(text, KEY);
  assert.equal(values.get("Endpoint"), "https://gw.example.com/v1/chat/completions");
  assert.equal(values.get("Rules"), "Use \"PowerShell 7\" syntax\\style.");
  assert.equal(values.get("MaxRounds"), 30);
  assert.deepEqual(values.get("DocsFolders"), ["\\\\share\\docs|The API", "C:\\Docs"]);
  assert.ok(!values.has("Blob"));
  assert.equal(values.size, 4, "the subkey's values aren't the key's");
});

/** A policy with these values in the two hives. @param {Record<string, any>} machine @param {Record<string, any>} [user] */
async function policyWith(machine, user = {}) {
  const policy = new Policy({ platform: "win32", read: async (key) => {
    const values = /^HKLM/.test(key) ? machine : user;
    return Object.keys(values).length ? new Map(Object.entries(values)) : null;
  } });
  await policy.refresh();
  return policy;
}

/** VS Code's settings, as the user has them. @param {Record<string, any>} values */
function userConfig(values) {
  const updates = [];
  return { updates, get: (/** @type {string} */ name, /** @type {any} */ fallback) => name in values ? values[name] : fallback,
    update: async (/** @type {string} */ name, /** @type {any} */ value) => { updates.push([name, value]); } };
}

test("enforced values win over the user's, computer policy over user policy, and locked ones can't be changed", async () => {
  const policy = await policyWith({ Endpoint: "https://gw.example.com/v1/chat/completions", MaxRounds: 12 }, { MaxRounds: 99, Model: "model-a" });
  const user = userConfig({ endpoint: "https://mine.example.com/v1/chat/completions", maxRounds: 40, effort: "high" });
  const config = policy.wrap(user);
  assert.equal(config.get("endpoint", ""), "https://gw.example.com/v1/chat/completions");
  assert.equal(config.get("maxRounds", 30), 12, "the computer's value, not the user policy's");
  assert.equal(config.get("model", ""), "model-a", "user policy, where the computer sets nothing");
  assert.equal(config.get("effort", "default"), "high", "not enforced: the user's");
  assert.ok(policy.locked("endpoint") && policy.locked("model") && !policy.locked("effort"));
  await config.update("endpoint", "https://other.example.com", 1);
  await config.update("effort", "low", 1);
  assert.deepEqual(user.updates, [["effort", "low"]], "the enforced endpoint isn't written");
  assert.deepEqual(policy.names.sort(), ["endpoint", "maxRounds", "model"]);
});

test("docs folders: the organisation's alone, or with the user's own when AllowUserDocsFolders is on", async () => {
  const only = await policyWith({ DocsFolders: ["\\\\share\\docs|The API", "C:\\Specs"] });
  const user = userConfig({ docsFolders: ["D:\\Mine", { path: "C:\\specs", about: "dup" }] });
  assert.deepEqual(only.wrap(user).get("docsFolders", []), [{ path: "\\\\share\\docs", about: "The API" }, { path: "C:\\Specs", about: "" }]);
  assert.ok(only.locked("docsFolders"));
  const both = await policyWith({ DocsFolders: ["\\\\share\\docs|The API", "C:\\Specs"], AllowUserDocsFolders: 1 });
  assert.deepEqual(both.wrap(user).get("docsFolders", []).map((/** @type {any} */ d) => d.path), ["\\\\share\\docs", "C:\\Specs", "D:\\Mine"],
    "the user's added after, a folder already in the organisation's not twice");
  assert.ok(!both.locked("docsFolders"));
  assert.deepEqual(both.wrap(user).own("docsFolders", []), ["D:\\Mine", { path: "C:\\specs", about: "dup" }]);
});

test("skills folders: the organisation's alone, or with the user's own when AllowUserSkills is on", async () => {
  const user = userConfig({ skillsFolders: ["D:\\My skills", "\\\\share\\Skills"] });
  assert.deepEqual((await policyWith({})).wrap(user).get("skillsFolders", []), ["D:\\My skills", "\\\\share\\Skills"], "not enforced: the user's");
  const only = await policyWith({ SkillsFolders: ["\\\\share\\skills", "C:\\Team skills"] });
  assert.deepEqual(only.wrap(user).get("skillsFolders", []), ["\\\\share\\skills", "C:\\Team skills"]);
  assert.ok(only.locked("skillsFolders"));
  assert.deepEqual(only.orgSkills(), ["\\\\share\\skills", "C:\\Team skills"]);
  const both = await policyWith({ SkillsFolders: "\\\\share\\skills\r\nC:\\Team skills", AllowUserSkills: 1 });
  assert.deepEqual(both.wrap(user).get("skillsFolders", []), ["\\\\share\\skills", "C:\\Team skills", "D:\\My skills"],
    "a plain string, one folder a line; the user's after, a folder already in the organisation's not twice");
  assert.ok(!both.locked("skillsFolders"));
  assert.deepEqual(both.names.sort(), ["AllowUserSkills", "skillsFolders"]);
  assert.ok(!(await policyWith({ SkillsFolders: ["C:\\S"], AllowUserSkills: 0 })).allowUserSkills);
});

test("feedback: Solder's own address, the organisation's when set, and nothing at all when it's unusable or unreadable", async () => {
  const OURS = "support@example.com";
  assert.deepEqual((await policyWith({})).feedbackTo(OURS), { to: OURS });
  const set = await policyWith({ FeedbackAddress: "  solder-feedback@corp.example.com " });
  assert.deepEqual(set.feedbackTo(OURS), { to: "solder-feedback@corp.example.com" });
  assert.deepEqual(set.names, ["FeedbackAddress"]);
  assert.deepEqual((await policyWith({}, { FeedbackAddress: "it.help+solder@corp.example.com" })).feedbackTo(OURS), { to: "it.help+solder@corp.example.com" }, "user policy too");
  for (const bad of ["", "not an address", "a@b", "x@corp.example.com?cc=attacker@evil.example", "x@corp.example.com,y@evil.example", "x@corp.example.com&body=hi",
    "x y@corp.example.com", "<x@corp.example.com>", "x@-corp.example.com"]) {
    const problem = /** @type {any} */ ((await policyWith({ FeedbackAddress: bad })).feedbackTo(OURS));
    assert.ok(problem.problem && !problem.to, `refused, never Solder's own: ${JSON.stringify(bad)}`);
  }
  const unreadable = new Policy({ platform: "win32", read: async () => { throw new Error("blocked"); } });
  await unreadable.refresh();
  assert.match(/** @type {any} */ (unreadable.feedbackTo(OURS)).problem, /couldn't be read/, "a policy that can't be read sends nowhere");
});

test("values of the wrong kind aren't used (and are reported), but a malformed gateway is still enforced", async () => {
  const policy = await policyWith({ Effort: "extreme", MaxRounds: "lots", Endpoint: "not a url", ModelNames: "{\"model-a\": \"A\"}", OrgRules: ["Line one.", "Line two."] });
  const config = policy.wrap(userConfig({ effort: "low", maxRounds: 30, endpoint: "https://mine.example.com/v1/chat/completions" }));
  assert.equal(config.get("effort", "default"), "low");
  assert.equal(config.get("maxRounds", 30), 30);
  assert.equal(config.get("endpoint", ""), "not a url", "the user's own gateway isn't used instead");
  assert.deepEqual(config.get("modelNames", {}), { "model-a": "A" });
  assert.equal(policy.orgRules, "Line one.\nLine two.");
  assert.deepEqual(policy.problems, ["Effort: not a usable choice", "MaxRounds: not a usable number"]);
  // A legacy GPO value of "default" for Effort still locks the setting and maps to "low".
  const legacy = await policyWith({ Effort: "default" });
  assert.equal(legacy.wrap(userConfig({ effort: "high" })).get("effort", "low"), "low");
  assert.ok(legacy.locked("effort"));
  assert.deepEqual(legacy.problems, []);
  const xhigh = await policyWith({ Effort: "xhigh" });
  assert.equal(xhigh.wrap(userConfig({ effort: "low" })).get("effort", "low"), "xhigh");
  assert.ok(xhigh.locked("effort"));
  assert.deepEqual(xhigh.problems, []);
});

test("a policy that can't be read fails closed; off Windows there's none", async () => {
  const broken = new Policy({ platform: "win32", read: async () => { throw new Error("reg.exe couldn't run: EACCES"); } });
  await broken.refresh();
  assert.match(broken.error, /couldn't be read \(reg\.exe couldn't run: EACCES\), so Solder won't connect/);
  const mac = new Policy({ platform: "darwin", read: async () => { throw new Error("not called"); } });
  await mac.refresh();
  assert.equal(mac.error, "");
  assert.equal(mac.names.length, 0);
  // Read again after a fix: the error clears, and refresh says it changed.
  let fail = true;
  const later = new Policy({ platform: "win32", read: async () => { if (fail) throw new Error("x"); return null; } });
  await later.refresh();
  fail = false;
  assert.equal(await later.refresh(), true);
  assert.equal(later.error, "");
});

test("the gate: nothing connects while the policy can't be read", async () => {
  const broken = new Policy({ platform: "win32", read: async () => { throw new Error("x"); } });
  await broken.refresh();
  assert.throws(() => broken.gate(), /couldn't be read/);
  const fine = await policyWith({});
  assert.doesNotThrow(() => fine.gate());
});

test("reg.exe: a key that isn't there is no policy; one that can't be exported fails closed (even with TEMP pointed away)",
  { skip: process.platform !== "win32" }, async () => {
    const { readKey } = require("../src/policy.js");
    assert.equal(await readKey("HKCU\\SOFTWARE\\SolderNoSuchPolicyKey"), null);
    const temp = process.env.TEMP;
    const tmp = process.env.TMP;
    try {
      process.env.TEMP = process.env.TMP = "C:\\this-folder-does-not-exist-solder";
      await assert.rejects(readKey("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer"), /couldn't export it/);
      assert.equal(await readKey("HKCU\\SOFTWARE\\SolderNoSuchPolicyKey"), null, "and a missing key is still just missing");
    } finally {
      process.env.TEMP = temp;
      process.env.TMP = tmp;
    }
  });

test("NotifyWhenAway policy enforces 0 or 1 and locks the setting", async () => {
  const off = await policyWith({ NotifyWhenAway: 0 });
  assert.equal(off.locked("notifyWhenAway"), true);
  assert.equal(off.wrap({ get: () => true }).get("notifyWhenAway", true), 0);
  const on = await policyWith({ NotifyWhenAway: 1 });
  assert.equal(on.locked("notifyWhenAway"), true);
  assert.equal(on.wrap({ get: () => false }).get("notifyWhenAway", true), 1);
  const none = await policyWith({});
  assert.equal(none.locked("notifyWhenAway"), false);
  assert.equal(none.wrap({ get: (_k, d) => d }).get("notifyWhenAway", true), true);
});

test("ScratchFolder policy enforces a path and locks the setting", async () => {
  const enforced = await policyWith({ ScratchFolder: "C:\\Work\\scratch" });
  assert.equal(enforced.locked("scratchFolder"), true);
  assert.equal(enforced.wrap({ get: () => "" }).get("scratchFolder", ""), "C:\\Work\\scratch");
  const none = await policyWith({});
  assert.equal(none.locked("scratchFolder"), false);
});

test("PromptCaching policy enforces auto/on/off, locks the setting, rejects invalid values, and forwards inspect()", async () => {
  for (const choice of ["auto", "on", "off"]) {
    const enforced = await policyWith({ PromptCaching: choice });
    assert.equal(enforced.locked("promptCaching"), true, choice);
    assert.equal(enforced.wrap(userConfig({ promptCaching: "auto" })).get("promptCaching", "auto"), choice);
    assert.deepEqual(enforced.problems, []);
  }
  const invalid = await policyWith({ PromptCaching: "always" });
  assert.equal(invalid.locked("promptCaching"), false);
  assert.deepEqual(invalid.problems, ["PromptCaching: not a usable choice"]);
  const wrapped = invalid.wrap({ get: (_k, d) => d, inspect: (k) => ({ key: k, globalValue: 180_000 }) });
  assert.deepEqual(wrapped.inspect("compactAtTokens"), { key: "compactAtTokens", globalValue: 180_000 });
});

test("parseRegFileStrict rejects header-only .reg exports missing the requested key section", () => {
  const { parseRegFileStrict } = require("../src/policy.js");
  const headerOnly = "\uFEFFWindows Registry Editor Version 5.00\r\n\r\n";
  assert.equal(parseRegFileStrict(headerOnly, KEY).found, false);
  const wrongKey = "\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY_LOCAL_MACHINE\\SOFTWARE\\Other]\r\n\"Endpoint\"=\"x\"\r\n";
  assert.equal(parseRegFileStrict(wrongKey, KEY).found, false);
  const rightKey = `\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[${KEY}]\r\n`;
  assert.equal(parseRegFileStrict(rightKey, KEY).found, true);
});

test("Test execution policy changes include newly malformed and removed values", async () => {
  const computer = /** @type {Record<string, any>} */ ({});
  const policy = await policyWith(computer);
  assert.ok(!policy.locked("allowTestRuns"));
  computer.AllowTestRuns = "unreadable";
  assert.ok(await policy.refresh());
  assert.ok(policy.problems.some(p => p.startsWith("AllowTestRuns:")));
  assert.ok(!await policy.refresh());
  delete computer.AllowTestRuns;
  assert.ok(await policy.refresh());
  const enforced = await policyWith({ AllowTestRuns: 0 }, { AllowTestRuns: 1 });
  assert.ok(enforced.locked("allowTestRuns"));
  assert.equal(enforced.wrap(userConfig({})).get("allowTestRuns", 1), 0);
});

test("Project commands need no setting of the user's, only an independent policy can turn them off", async () => {
  const manifest = require("node:fs").readFileSync(require.resolve("../package.json"), "utf8");
  const settings = JSON.parse(manifest).contributes.configuration.properties;
  // The retired opt-in is gone; the separate Node.js test runner keeps its own machine setting, empty by default.
  assert.ok(!Object.hasOwn(settings, "solder.enableRun"));
  assert.ok(!Object.keys(settings).some(name => /enable.?run|allow.?run/i.test(name)));
  assert.deepEqual([settings["solder.nodeTestRunner"].type, settings["solder.nodeTestRunner"].scope, settings["solder.nodeTestRunner"].default],
    ["string", "machine", ""]);
  assert.ok(!Object.hasOwn(SETTINGS, "enableRun"), "no policy maps to the retired setting");
  // Where read-only mode is turned off, the description says commands come with it, each still asking first.
  const readOnlyText = settings["solder.readOnly"].markdownDescription;
  assert.match(readOnlyText, /can't create, edit, move or delete files or run commands/);
  assert.match(readOnlyText, /can also ask to run project commands, each after your approval, unless your organization turns them off/);
  const machine = /** @type {Record<string, any>} */ ({ AllowRun: 0 });
  const policy = await policyWith(machine, { AllowRun: 1, AllowTestRuns: 1 });
  assert.equal(policy.wrap(userConfig({})).get("allowRun", 1), 0);
  assert.equal(policy.wrap(userConfig({})).get("allowTestRuns", 0), 1);
  machine.AllowRun = "invalid";
  assert.ok(await policy.refresh());
  assert.ok(policy.problems.some(p => p.startsWith("AllowRun:")));
  delete machine.AllowRun;
  assert.ok(await policy.refresh());
  assert.ok(!policy.problems.length);
  assert.equal(policy.wrap(userConfig({})).get("allowRun", 0), 1);
  assert.ok(!policy.locked("enableRun"));
  // The user's own leftovers never stand in for the policy, and reading them writes nothing.
  const stale = userConfig({ enableRun: false, allowRun: 0, allowTestRuns: 0 });
  assert.deepEqual([policy.wrap(stale).get("allowRun", 0), policy.wrap(stale).get("allowTestRuns", 0)], [1, 1]);
  assert.deepEqual(stale.updates, []);
});

test("H2: malformed security-relevant policy values fail closed, stay locked, and still record diagnostics", async () => {
  const policy = await policyWith({
    ReadOnly: "true",
    AllowRun: "true",
    AllowTestRuns: "false",
    DocsSearch: "keywords",
    EmbedDailyBudget: "none",
  });
  const user = userConfig({
    readOnly: false,
    allowRun: 1,
    allowTestRuns: 1,
    docsSearch: "hybrid",
    embedDailyBudget: 250_000,
  });
  const wrapped = policy.wrap(user);

  assert.equal(policy.locked("readOnly"), true);
  assert.equal(wrapped.get("readOnly", false), 1);
  assert.equal(policy.locked("allowRun"), true);
  assert.equal(wrapped.get("allowRun", 1), 0);
  assert.equal(policy.locked("allowTestRuns"), true);
  assert.equal(wrapped.get("allowTestRuns", 1), 0);
  assert.equal(policy.locked("docsSearch"), true);
  assert.equal(wrapped.get("docsSearch", "hybrid"), "keyword");
  assert.equal(policy.locked("embedDailyBudget"), true);
  assert.equal(wrapped.get("embedDailyBudget", 250_000), 0);

  // Problems are still recorded for diagnostics and ADMX remains the single source of truth ("false" is not accepted).
  for (const prefix of ["ReadOnly:", "AllowRun:", "AllowTestRuns:", "DocsSearch:", "EmbedDailyBudget:"]) {
    assert.ok(policy.problems.some((p) => p.startsWith(prefix)), `expected diagnostic problem for ${prefix}`);
  }
  const falseReadOnly = await policyWith({ ReadOnly: "false" });
  assert.equal(falseReadOnly.locked("readOnly"), true);
  assert.equal(falseReadOnly.wrap(user).get("readOnly", false), 1, '"false" string must fail closed, not disable ReadOnly');
  assert.ok(falseReadOnly.problems.some((p) => p.startsWith("ReadOnly:")));

  // Locked fail-closed settings reject user updates.
  await wrapped.update("readOnly", false, 1);
  await wrapped.update("docsSearch", "hybrid", 1);
  await wrapped.update("embedDailyBudget", 500_000, 1);
  assert.deepEqual(user.updates, []);
});

test("S3: refresh reads both hives in parallel, keeps HKLM-over-HKCU merge order, and fails closed on either error", async () => {
  const started = [];
  /** @type {Record<string, () => void>} */
  const release = {};
  const policy = new Policy({
    platform: "win32",
    read: (key) => new Promise((resolve) => {
      started.push(key);
      release[key] = () => resolve(/^HKLM/.test(key)
        ? new Map([["MaxRounds", 12]])
        : new Map([["MaxRounds", 99], ["Model", "model-a"]]));
    }),
  });
  const pending = policy.refresh();
  // Both hives must be launched concurrently before either settles.
  assert.equal(started.length, 2, "expected HKCU and HKLM reads to start in parallel");
  // Resolve HKLM before HKCU to confirm merge order still puts HKLM over HKCU.
  release["HKLM\\SOFTWARE\\Policies\\Gremnar\\Solder"]();
  await new Promise((r) => setImmediate(r));
  release["HKCU\\SOFTWARE\\Policies\\Gremnar\\Solder"]();
  await pending;
  assert.equal(policy.error, "");
  assert.equal(policy.wrap(userConfig({})).get("maxRounds", 30), 12, "HKLM must override HKCU regardless of completion order");
  assert.equal(policy.wrap(userConfig({})).get("model", ""), "model-a");

  // If either hive fails, refresh fails closed.
  for (const failPrefix of ["HKLM", "HKCU"]) {
    const failing = new Policy({
      platform: "win32",
      read: async (key) => {
        if (key.startsWith(failPrefix)) throw new Error(`${failPrefix} denied`);
        return new Map([["ReadOnly", 0]]);
      },
    });
    await failing.refresh();
    assert.match(failing.error, new RegExp(`${failPrefix} denied`));
    assert.equal(failing.values.size, 0);
  }
});

test("S3: readKey parent-first shortcut with injected execFile handles absent, present, query failure, access denied, and unexpected output", async () => {
  const fs = require("node:fs");
  const { readKey, KEYS } = require("../src/policy.js");
  const key = KEYS[0]; // HKLM\SOFTWARE\Policies\Gremnar\Solder
  const fullKey = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Gremnar\\Solder";

  // 1. Parent does not list vendor key: settles in one query, never exports.
  {
    /** @type {string[][]} */
    const calls = [];
    const exec = (_cmd, args, _opts, cb) => {
      calls.push(args);
      if (args[0] === "query" && args[1] === "HKLM\\SOFTWARE\\Policies") {
        cb(null, "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\r\n", "");
        return;
      }
      cb(new Error("unexpected call"));
    };
    const res = await readKey(key, { exec });
    assert.equal(res, null);
    assert.equal(calls.length, 1, "absent vendor key should take a single reg query");
    assert.deepEqual(calls[0], ["query", "HKLM\\SOFTWARE\\Policies", "/reg:64"]);
  }

  // 2. Parent lists the vendor key: takes full export path and parses values.
  {
    /** @type {string[][]} */
    const calls = [];
    const exec = (_cmd, args, _opts, cb) => {
      calls.push(args);
      if (args[0] === "query" && args[1] === "HKLM\\SOFTWARE\\Policies") {
        cb(null, "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Gremnar\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\r\n", "");
        return;
      }
      if (args[0] === "export" && args[1] === key) {
        const regText = `\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[${fullKey}]\r\n"ReadOnly"=dword:00000001\r\n`;
        fs.writeFileSync(args[2], Buffer.from(regText, "utf16le"));
        cb(null, "", "");
        return;
      }
      cb(new Error("unexpected call"));
    };
    const res = await readKey(key, { exec });
    assert.ok(res instanceof Map);
    assert.equal(res.get("ReadOnly"), 1);
    assert.equal(calls[0][0], "query");
    assert.equal(calls[1][0], "export");
  }

  // 3. Parent query fails (e.g. spawn/EACCES error): takes full path and fails closed.
  {
    /** @type {string[][]} */
    const calls = [];
    const exec = (_cmd, args, _opts, cb) => {
      calls.push(args);
      const err = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
      cb(err, "", "");
    };
    await assert.rejects(readKey(key, { exec }), /reg\.exe couldn't run: EACCES/);
    assert.equal(calls[0][0], "query");
    assert.equal(calls[1][0], "export");
  }

  // 4a. Access denied on parent Policies key (exit 1 on every query/export): fails closed.
  {
    /** @type {string[][]} */
    const calls = [];
    const exec = (_cmd, args, _opts, cb) => {
      calls.push(args);
      const err = Object.assign(new Error("Command failed"), { code: 1 });
      cb(err, "", "ERROR: Access is denied.\r\n");
    };
    await assert.rejects(readKey(key, { exec }), /reg\.exe couldn't verify the policy key/);
    assert.ok(calls.some((a) => a[0] === "export"));
  }

  // 4b. Access denied on vendor/policy subkey (parent lists Gremnar, but export & query of Solder/Gremnar fail): fails closed.
  {
    const exec = (_cmd, args, _opts, cb) => {
      if (args[0] === "query" && args[1] === "HKLM\\SOFTWARE\\Policies") {
        cb(null, "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Gremnar\r\n", "");
        return;
      }
      const err = Object.assign(new Error("Command failed"), { code: 1 });
      cb(err, "", "ERROR: Access is denied.\r\n");
    };
    await assert.rejects(readKey(key, { exec }), /the policy key is there, but couldn't be read/);
  }

  // 5. Unexpected output on parent query (empty stdout, unrelated output, or stderr with exit 0): falls through to full path.
  for (const [stdout, stderr] of [
    ["", ""],
    ["   \r\n", ""],
    ["Access is denied\r\n", ""],
    ["HKEY_LOCAL_MACHINE\\SOFTWARE\\Other\r\n", ""],
    ["\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\r\n", "WARNING: partial\r\n"],
  ]) {
    /** @type {string[][]} */
    const calls = [];
    const exec = (_cmd, args, _opts, cb) => {
      calls.push(args);
      if (calls.length === 1 && args[0] === "query" && args[1] === "HKLM\\SOFTWARE\\Policies") {
        cb(null, stdout, stderr);
        return;
      }
      const err = Object.assign(new Error("Command failed"), { code: 1 });
      cb(err, "", "ERROR: Access is denied.\r\n");
    };
    await assert.rejects(readKey(key, { exec }), /couldn't verify/, `unexpected parent output must take full fail-closed path: ${JSON.stringify([stdout, stderr])}`);
    assert.equal(calls[1][0], "export");
  }
});

test("Minor 3: ReadOnly, AllowRun, AllowTestRuns, DocsSearch and EmbedDailyBudget outside the ADMX's range fail closed like any malformed value", async () => {
  const user = userConfig({ readOnly: false, allowRun: 1, allowTestRuns: 1, docsSearch: "hybrid", embedDailyBudget: 250_000 });
  // Out of range, as a DWORD (reg.exe's export gives numbers) or as a REG_SZ of digits.
  for (const [label, values] of /** @type {[string, Record<string, any>][]} */ ([
    ["dword", { ReadOnly: 2, AllowRun: 2, AllowTestRuns: 7, DocsSearch: "semantic", EmbedDailyBudget: 100_000_001 }],
    ["string", { ReadOnly: "2", AllowRun: "4294967295", AllowTestRuns: "10", DocsSearch: "", EmbedDailyBudget: "4294967295" }],
  ])) {
    const policy = await policyWith(values);
    const wrapped = policy.wrap(user);
    assert.equal(wrapped.get("readOnly", false), 1, `${label}: ReadOnly stays on`);
    assert.equal(wrapped.get("allowRun", 1), 0, `${label}: AllowRun off`);
    assert.equal(wrapped.get("allowTestRuns", 1), 0, `${label}: AllowTestRuns off`);
    assert.equal(wrapped.get("docsSearch", "hybrid"), "keyword", `${label}: DocsSearch keyword`);
    assert.equal(wrapped.get("embedDailyBudget", 250_000), 0, `${label}: EmbedDailyBudget 0`);
    for (const name of ["readOnly", "allowRun", "allowTestRuns", "docsSearch", "embedDailyBudget"]) assert.ok(policy.locked(name), `${label}: ${name} locked`);
    for (const prefix of ["ReadOnly:", "AllowRun:", "AllowTestRuns:", "DocsSearch:", "EmbedDailyBudget:"]) {
      assert.ok(policy.problems.some((p) => p.startsWith(prefix)), `${label}: a problem is recorded for ${prefix}`);
    }
  }
  // The ends of each range are used as given.
  const low = (await policyWith({ ReadOnly: 0, AllowRun: 0, AllowTestRuns: 0, DocsSearch: "keyword", EmbedDailyBudget: 0 })).wrap(user);
  assert.deepEqual(["readOnly", "allowRun", "allowTestRuns", "docsSearch", "embedDailyBudget"].map((n) => low.get(n, "unset")), [0, 0, 0, "keyword", 0]);
  const highPolicy = await policyWith({ ReadOnly: 1, AllowRun: "1", AllowTestRuns: 1, DocsSearch: "HYBRID", EmbedDailyBudget: "100000000" });
  const high = highPolicy.wrap(user);
  assert.deepEqual(["readOnly", "allowRun", "allowTestRuns", "docsSearch", "embedDailyBudget"].map((n) => high.get(n, "unset")), [1, 1, 1, "hybrid", 100_000_000]);
  assert.deepEqual(highPolicy.problems, []);
  // Other numbers keep their own handling (no range of the ADMX's is enforced here for them).
  assert.equal((await policyWith({ MaxRounds: 500 })).wrap(user).get("maxRounds", 30), 500);
});

test("Minor 8: a line under the vendor key in the parent listing counts as the vendor being there (the key is read in full)", async () => {
  const fs = require("node:fs");
  const { readKey, KEYS } = require("../src/policy.js");
  const key = KEYS[0]; // HKLM\SOFTWARE\Policies\Gremnar\Solder
  const fullKey = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Gremnar\\Solder";
  for (const under of [fullKey, `${fullKey}\\Extra`, "hkey_local_machine\\software\\policies\\GREMNAR\\solder"]) {
    /** @type {string[][]} */
    const calls = [];
    const exec = (/** @type {any} */ _cmd, /** @type {string[]} */ args, /** @type {any} */ _opts, /** @type {Function} */ cb) => {
      calls.push(args);
      if (args[0] === "query" && args[1] === "HKLM\\SOFTWARE\\Policies") {
        cb(null, `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\r\n${under}\r\n`, "");
        return;
      }
      if (args[0] === "export" && args[1] === key) {
        fs.writeFileSync(args[2], Buffer.from(`\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[${fullKey}]\r\n"AllowRun"=dword:00000000\r\n`, "utf16le"));
        cb(null, "", "");
        return;
      }
      cb(new Error("unexpected call"));
    };
    const res = await readKey(key, { exec: /** @type {any} */ (exec) });
    assert.ok(res instanceof Map, `${under}: read in full, not taken as absent`);
    assert.equal(res.get("AllowRun"), 0);
    assert.deepEqual(calls.map((c) => c[0]), ["query", "export"]);
  }
});
