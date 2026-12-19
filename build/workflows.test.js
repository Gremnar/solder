// @ts-check
"use strict";
// The workflows can't run here: these hold the parts of them that are easy to undo by accident.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

/** @param {string} name */
const read = (name) => fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", name), "utf8").replace(/\r\n/g, "\n");

/** A step's `run: |` script, dedented. @param {string} text @param {string} job @param {string} name */
function step(text, job, name) {
  const lines = text.split("\n");
  let i = lines.indexOf(`  ${job}:`);
  assert.ok(i >= 0, name);
  while (++i < lines.length && !/^ {2}\S/.test(lines[i]) && lines[i].trim() !== `- name: ${name}`);
  assert.ok(i < lines.length && lines[i].trim() === `- name: ${name}`, `${job} / ${name}`);
  while (!/^\s+run: \|$/.test(lines[++i])) assert.ok(!/^\s+- name:/.test(lines[i]), `${name} has a run block`);
  const indent = lines[i].indexOf("run:") + 2;
  const out = [];
  while (++i < lines.length && (lines[i].trim() === "" || lines[i].search(/\S/) >= indent)) out.push(lines[i].slice(indent));
  return out.join("\n").trim();
}

/** A job's lines, its name line included. @param {string} text @param {string} name */
function job(text, name) {
  const lines = text.split("\n");
  const i = lines.indexOf(`  ${name}:`);
  assert.ok(i >= 0, name);
  let end = i + 1;
  while (end < lines.length && !/^ {0,2}\S/.test(lines[end])) end++;
  return lines.slice(i, end).join("\n");
}

/** @param {string} text @param {string} key */
const pins =(text, key) => [...text.matchAll(new RegExp(`^ +${key}: "([^"]+)"$`, "gm"))].map((m) => m[1]);

test("The tests' and the release check's standalone Node.js are one pinned 24.x, checked the same way", () => {
  const tests = read("tests.yml"), market = read("marketplace.yml");
  assert.deepEqual(pins(tests, "NODE_VERSION"), pins(market, "NODE_VERSION"));
  assert.deepEqual(pins(tests, "NODE_SHA256"), pins(market, "NODE_SHA256"));
  assert.match(pins(tests, "NODE_VERSION").join(), /^24\.\d+\.\d+$/);
  assert.match(pins(tests, "NODE_SHA256").join(), /^[0-9a-f]{64}$/);
  const name = "Node.js, checked against its published SHA-256";
  assert.equal(step(tests, "node24", name), step(market, "check", name));
  assert.match(step(tests, "node24", name), /if \[ "\$digest" != "\$NODE_SHA256" \]/);
  // The node24 job fails on the skip reason the standalone-runtime tests give.
  const run = step(tests, "node24", "Tests, with none skipped for want of a standalone Node.js");
  const failOn = /^if grep -E '([^']+)' tap\.txt > \/dev\/null; then$/m.exec(run)?.[1] ?? "";
  const skipLine = new RegExp(failOn); // the ERE is the same in JavaScript
  const skip = /skip: !\w+ && "(Needs a standalone Node\.js[^"]*)"/;
  for (const file of ["test-runner.test.js", "run-scope.test.js", "command-runner.test.js"]) {
    const reason = skip.exec(fs.readFileSync(path.join(__dirname, "..", "test", file), "utf8"))?.[1] ?? "";
    assert.ok(reason.startsWith("Needs a standalone Node.js"), file);
    assert.match(`ok 12 - runs a named test # SKIP ${reason}`, skipLine, file);
    assert.match(`    ok 3 - in a suite # SKIP ${reason}`, skipLine, file);
    // Only a result line's directive counts: a # in a test's output or name is written \#.
    assert.doesNotMatch(`# \\# SKIP ${reason}`, skipLine, file);
    assert.doesNotMatch(`ok 4 - a name with \\# SKIP ${reason} in it`, skipLine, file);
  }
  // With tap.txt missing, empty or cut short, there would be no skips to see: that fails first.
  const guard = /^if ! test -s tap\.txt \|\| ! grep -qE '\^# tests \[1-9\]\[0-9\]\*\$' tap\.txt; then\n {2}echo "::error::[^\n]+"\n {2}exit 1\nfi$/m.exec(run);
  assert.ok(guard && guard.index < run.indexOf(failOn), "tap.txt is checked before its skips are read");
});

test("Workflow tokens stay out of .git/config, GITHUB_ENV and command lines; every media script is syntax-checked", () => {
  for (const name of ["tests.yml", "marketplace.yml"]) {
    const text = read(name);
    assert.ok(!/x-access-token:\$\{?GH_TOKEN/.test(text), `${name}: a token in a remote URL`);
    assert.ok(!/>>\s*"?\$\{?GITHUB_ENV/.test(text), `${name}: something passed on in GITHUB_ENV`);
    assert.ok(!/--(user|header)\s+"[^"]*\$\{?(credential|oidc|ACTIONS_ID_TOKEN_REQUEST_TOKEN|MARKETPLACE_CREDENTIAL)/i.test(text), `${name}: a token on curl's command line`);
  }
  const market = read("marketplace.yml");
  const publish = step(market, "publish", "Publish it to the Marketplace (Trusted Publishing)");
  assert.equal(publish.match(/curl --config -/g)?.length, 3);
  assert.match(market, /^ {2}check:\n(?:(?! {2}\S).*\n)*? {4}permissions:\n {6}contents: read\n(?! {6})/m, "the check job gets no OIDC token");
  const tests = read("tests.yml");
  for (const job of ["test", "node24"]) assert.match(step(tests, job, "Get the code"), /GIT_CONFIG_VALUE_0=/);
  assert.match(step(tests, "test", "Syntax"), /\bmedia\/\*\.js\b/);
  assert.ok(fs.readdirSync(path.join(__dirname, "..", "media")).includes("visual.js"));
});

test("Publishing waits for the release check to pass, and its tokens go over HTTPS only, TLS 1.2 or later", () => {
  const market = read("marketplace.yml");
  const publish = job(market, "publish");
  assert.match(publish, /^ {4}needs: check$/m, "the publish job needs the check job");
  assert.doesNotMatch(publish, /^ {4}if:/m, "nothing lets the publish job run when the check job didn't pass");
  assert.match(publish, /^ {6}id-token: write\b/m);
  assert.doesNotMatch(market.replace(publish, ""), /id-token/, "only the publish job gets an OIDC token");
  // Every curl in either workflow: the token-bearing ones and the Node.js download.
  const calls = ["tests.yml", "marketplace.yml"].flatMap((name) => read(name).split("\n").filter((l) => /^\s*curl\s/.test(l)));
  assert.equal(calls.length, 5);
  for (const call of calls) assert.match(call, / --proto '=https' --tlsv1\.2 /, call.trim());
  const tokens = step(market, "publish", "Publish it to the Marketplace (Trusted Publishing)").split("\n").filter((l) => /\bcurl\b/.test(l) && !/^\s*#/.test(l));
  assert.deepEqual(tokens.map((l) => l.trim().split(" ").slice(0, 6).join(" ")), Array(3).fill("curl --config - --proto '=https' --tlsv1.2"));
});
