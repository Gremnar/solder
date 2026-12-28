// @ts-check
"use strict";
// Real serialized automatic-memory turns, review and meaning recall. No socket or editor.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { commitLine, knowledgeSendFixture } = require("./memory-input.js");
const { snapshot, digest } = require("../src/knowledge.js");
const { KnowledgeUI } = require("../src/knowledge-ui.js");

const fixture = knowledgeSendFixture();
const { base, marker, api, memorySetup, memoryControls, meaningSetup } = fixture;

// Real serialized requests, native and text operations. No socket or VS Code.
for (const assist of [false, true]) test("memory operations and revocable recall on " + (assist ? "Assist" : "Tool"), async t => {
  const { panel, memory, settings, gateway, run, fresh, scope, project, sent, store, events } = await memorySetup(t);
  const pick = memoryControls(panel.knowledge);
  await pick(true, "toggle", "Enable");
  Object.assign(settings, { maxRounds: 10, assistModels: assist ? ["model-a"] : [], assistSessionBlock: "session" });
  const serialize = gateway._streamOnce;
  const wire = () => sent.at(-1).messages.map((/** @type {any} */ m) => m.content).join("\n");
  const count = (/** @type {string} */ text) => wire().split(text).length - 1;
  let ref = "";
  const step = async (/** @type {string} */ question, /** @type {any[]} */ script = []) => {
    const before = sent.length;
    const firstEvent = events.length;
    gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
      await serialize(...args);
      const p = sent.at(-1);
      if (assist) assert.ok(!p.tools && p.messages.length === 1 && p.messages[0].role === "user");
      else {
        const names = p.tools.map((/** @type {any} */ d) => d.function.name).filter((/** @type {string} */ n) => n.startsWith("memory_"));
        assert.deepEqual(names, !settings.automaticMemory ? [] : ["memory_search", "memory_read", "memory_commit"]);
      }
      const reply = script.shift()?.();
      const session = assist ? { fields: { session_id: "held" } } : null;
      if (!reply || typeof reply === "string") return { content: reply || "Done.", calls: [], finishReason: "stop", session,
        usage: { prompt_tokens: 12000, total_tokens: 12100 } };
      if (assist) {
        const content = "SOLDER_MEMORY|" + JSON.stringify(reply);
        args[1](content.slice(0, 6));
        args[1](content.slice(6));
        return { content, calls: [], finishReason: "stop", session };
      }
      const { tool, ...input } = reply;
      return { content: "", calls: [{ id: "same", name: tool, arguments: JSON.stringify(input), extra: { signature: "opaque-test" } }], finishReason: "tool_calls" };
    };
    await run({ type: "send", chatId: panel.chat.id, text: question });
    const errors = events.slice(firstEvent).filter(e => e.type === "error");
    if (settings.automaticMemory) assert.deepEqual(errors, []);
    else {
      assert.match(errors[0]?.message, /unavailable memory/);
      assert.equal(sent.length, before + 1);
    }
    assert.equal(script.length, 0);
    assert.ok(sent.length > before);
    assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY|memory_(?:search|read|commit)|opaque-test|private-finding/);
    assert.doesNotMatch(events.filter(e => e.type === "delta").map(e => e.text).join(""), /SOLDER_MEMORY/);
  };
  const personal = "I prefer compact interfaces.", local = "This project uses spacious interfaces.";
  const changed = "Use roomy spacing for interfaces.", topic = "interface-style", question = "Which interface style applies?";
  const create = (/** @type {string} */ level, /** @type {string|undefined} */ text = undefined) => ({ tool: "memory_commit", scope: level, action: "create", topic, text });
  const read = () => ({ tool: "memory_read", topic, scope: "project" });
  const replace = () => ({ tool: "memory_commit", scope: "project", action: "replace", ref, text: changed });
  const getRef = () => {
    const row = wire().split("\n").find((/** @type {string} */ l) => l.startsWith('[{"topic":'));
    ref = JSON.parse(row)[0].ref;
    assert.ok(ref);
  };
  settings.automaticMemory = false; panel.memoryChanged();
  await step(local, [() => create("project", local)]);
  assert.equal(memory.read(scope).facts.length, 0, "an unsolicited operation never runs or enters history");
  settings.automaticMemory = true; panel.memoryChanged();
  fresh();
  await step(personal, [() => create("personal")]);
  assert.match(wire(), /Staged/);
  await step(local, [() => create("project", local)]);
  assert.match(wire(), /Personal saved/);
  fresh(project);
  await step(question);
  assert.equal(count(personal), 1);
  fresh();
  await step(question);
  assert.equal(count(local), 1);
  assert.equal(count(personal), 0);
  assert.doesNotMatch(store.text(panel.chat.id) || "", /spacious interfaces/);
  await step(question);
  assert.equal(count(local), assist ? 0 : 1);
  assert.equal(!!sent.at(-1).session_id, assist);
  fresh();
  await step("One suggestion was " + local + " Is that the saved interface style?", [read]);
  assert.equal(count(local), 2, "one quote and one complete row shared by automatic recall and explicit read");
  assert.equal(count('"topic":"interface-style"'), 1);
  fresh();
  const before = memory.read(scope).facts[0];
  await step("Switch to roomy spacing instead.", [
    () => {
      assert.equal(count(local), 0);
      return { tool: "memory_search", scope: "project", query: "interface-style" };
    },
    () => {
      assert.equal(count(local), 1);
      if (!assist) {
        const messages = sent.at(-1).messages;
        assert.equal(messages.at(-2).tool_calls[0].extra_content.signature, "opaque-test");
        assert.ok(messages.at(-1).content.includes(local), "a lookup leaves the earlier prompt prefix intact");
        assert.ok(!messages.find((/** @type {any} */ m) => m.role === "user").content.includes(local));
      }
      getRef();
      return { tool: "memory_read", scope: "project", ref };
    },
    () => { assert.equal(count(local), 1); return replace(); },
    () => { assert.match(wire(), /Staged/); return replace(); },
    () => { assert.match(wire(), /Staged/); return { ...replace(), action: "retire", text: undefined }; },
    () => { assert.match(wire(), /already staged/); },
  ]);
  const after = memory.read(scope).facts[0];
  assert.equal(after.id, before.id);
  assert.notEqual(after.rev, before.rev);
  assert.equal(after.text, changed);
  await step(question, [replace]);
  assert.match(wire(), /Conflict/);
  assert.equal(count(changed), 1);
  assert.equal(count(local), 0);
  await step(changed, [() => create("project", changed)]);
  assert.match(wire(), /No change/);
  assert.equal(memory.read(scope).facts[0].rev, after.rev);
  await step("Drop the local layout requirement.", [read, () => {
    getRef();
    return { tool: "memory_commit", scope: "project", action: "retire", ref };
  }]);
  assert.match(wire(), /Staged/);
  assert.equal(memory.read(scope).facts.length, 0);
  for (const folder of [scope.folder, project]) {
    fresh(folder);
    await step(question);
    assert.equal(count(personal), 1);
    assert.equal(count(changed), 0);
  }
  fresh();
  await step(question, [() => create("project", local)]);
  assert.match(wire(), /Skipped/);
  assert.equal(memory.read(scope).facts.length, 0, "a neutral question cannot restore a retired rule");
  fresh();
  const steer = "Wait, check the manifest instead.";
  const engine = () => panel.runs.get(panel.chat.id).engine;
  const start = sent.length;
  await step(local, [() => create("project", local), () => {
    engine().steer(steer, { context: "From the selection", chips: ["selection"] });
    return read();
  }]);
  assert.equal(sent.length, start + 3);
  assert.equal(count(steer), 1);
  assert.equal(count("From the selection"), 1);
  assert.equal(events.filter(e => e.type === "steer-sent").length, 1);
  assert.equal(panel.chat.messages[1].meta.typed, steer);
  assert.equal(memory.read(scope).facts.length, 0, "a queued steer invalidates the staged change");
  fresh();
  await step(question, [() => { engine().steer("Check spacing too."); return read(); }, () => {
    assert.equal(count(personal), 1, "a steer keeps current authorized recall");
    assert.equal(count("Check spacing too."), 1);
    return { tool: "memory_read", scope: "personal", topic };
  }, () => {
    assert.equal(count(personal), 1);
    return create("project", local);
  }]);
  assert.match(wire(), /lookups only/i);
  assert.match(panel.chat.messages[0].meta.recall.change, /Not saved/);
  assert.equal(memory.read(scope).facts.length, 0);
  fresh();
  await step(local, [() => create("project", local), () => {
    assert.match(wire(), /Staged/);
    settings.automaticMemory = false; panel.memoryChanged();
    settings.automaticMemory = true; panel.memoryChanged();
  }]);
  assert.equal(memory.read(scope).facts.length, 0, "reactivation cannot complete a prior staged change");
  fresh();
  await step(local, [() => create("project", local), () => {
    engine().steer(steer);
    engine().stop();
    return read();
  }]);
  assert.ok(events.some(e => e.type === "steer-unsent" && !e.send && e.text === steer));
  assert.match(panel.chat.messages[0].meta.recall.change, /stopped/);
  assert.equal(memory.read(scope).facts.length, 0, "Stop discards a pending edit");
  fresh();
  gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    await serialize(...args);
    const content = "Cut." + commitLine(sent.at(-1).messages, "Decision|interface-style|" + local);
    args[1](content.slice(0, 8));
    args[1](content.slice(8));
    return { content, calls: [], finishReason: "length" };
  };
  await run({ type: "send", text: local, chatId: panel.chat.id });
  assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY|memory_commit/);
  assert.equal(memory.read(scope).facts.length, 0, "cut replies cannot authorize a commit");
  assert.match(panel.chat.messages[0].meta.recall.change, /cut off/);

  fresh();
  await step(local, [() => ({ ...create("project", local), path: null, ref: null })]);
  const qualified = "This project uses spacious interfaces only for the kiosk.";
  const narrow = () => { getRef(); return { ...replace(), text: qualified }; };
  await step("Only for it.", [read, narrow]);
  assert.match(wire(), /Skipped/);
  await step("Only for the kiosk.", [read, narrow]);
  const peer = memory.read(scope);
  const old = peer.facts[0];
  assert.equal(old.text, qualified);
  fresh();
  await step("Switch to roomy spacing for interfaces.", [read, () => {
    getRef();
    memory.write(scope, peer, { old, next: { ...old, text: "Use small interfaces.", pinned: true } });
    return replace();
  }, () => {
    assert.match(wire(), /Conflict.*Continue without updating/);
    return read();
  }]);
  assert.match(wire(), /Conflict.*Continue without updating/);
  assert.equal(count(local), 0);
  assert.equal(memory.read(scope).facts[0].text, "Use small interfaces.");
  fresh();
  const ci = "CI uses Go for checks.";
  await step(ci, [() => ({ ...create("project", ci), topic: "build-checks" })]);
  fresh();
  const search = (/** @type {string} */ query, scope = "project") => ({ tool: "memory_search", query, scope });
  await step("Investigate.", [() => search("CI", "personal"), () => {
    assert.equal(count(ci), 0);
    return search("CI");
  }, () => {
    assert.equal(count(ci), 1);
    return search("Go");
  }]);
  assert.equal(count(ci), 1);

  fresh();
  const inline = "The marker is `SOLDER_MEMORY|` followed by JSON.";
  const first = events.length;
  gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    await serialize(...args);
    args[1](inline.slice(0, 21)); args[1](inline.slice(21));
    return { content: inline, calls: [], finishReason: "stop" };
  };
  await run({ type: "send", chatId: panel.chat.id, text: "Explain the marker." });
  assert.equal(panel.chat.messages.at(-1).content, inline);
  assert.equal(events.slice(first).filter(e => e.type === "delta").map(e => e.text).join(""), inline);
});

test("a named reversal, a replacement and a narrower scope require fresh, specific evidence", async t => {
  const { panel, memory, scope, ask, fresh } = await memorySetup(t);
  await memoryControls(panel.knowledge)(true, "toggle", "Enable");
  const personal = { key: "personal" };
  for (const q of ["I prefer compact interfaces. Kiosk only.", "I prefer kiosk-only compact interfaces.", "Looks good. I prefer compact interfaces."]) {
    await ask(q, "Personal|interface");
    assert.equal(memory.read(personal).facts.length, 0);
  }
  await ask("I only use Windows PowerShell 5.1.", "Personal|powershell");
  await ask("I prefer compact interfaces.", "Personal|interface");
  assert.equal(memory.read(personal).facts.length, 2);
  for (const q of ["Drop the compact interfaces preference.", "Across all my projects, drop that preference."]) {
    await ask(q, "RemovePersonal|interface");
    assert.equal(memory.read(personal).facts.length, 2);
  }
  await ask("Across all my projects, drop the compact interfaces preference.", "RemovePersonal|interface");
  assert.deepEqual(memory.read(personal).facts.map(f => f.topic), ["powershell"]);

  const vitest = "Use Vitest for unit tests.";
  const runner = "Decision|vitest-runner|";
  await ask("We use `Vitest` for unit tests\nadd one for parseRow", runner + vitest);
  const old = memory.read(scope).facts[0];
  assert.equal(old.text, vitest);
  for (const q of ["`We no longer use Vitest.`", "Drop the deployment runner. Check unit tests.",
    "Drop that rule. Check the unit runner.", "We no longer use Vitest. Use node:test instead."]) {
    fresh();
    await ask(q, "Remove|vitest-runner");
    assert.equal(memory.read(scope).facts[0].rev, old.rev);
  }
  await ask("We no longer use Vitest. Use node:test instead.", runner + "Use node:test for unit tests.");
  const current = memory.read(scope).facts[0];
  assert.equal(current.text, "Use node:test for unit tests.");
  for (const q of ["Should we stop using node:test?", "I propose we drop node:test.", "We should stop using node:test.",
    "Consider retiring node:test.", "We no longer use node:test. Use Vitest instead. Should we delete the test config?"]) {
    await ask(q, "Remove|vitest-runner");
    assert.equal(memory.read(scope).facts[0]?.rev, current.rev, q);
  }
  await ask("Looks good. We no longer use node:test. Should we delete the test config?", "Remove|vitest-runner");
  assert.equal(memory.read(scope).facts.length, 0);
  const ledger = "Decision|ledger-exports|";
  const tabs = "Use tabs for ledger exports.", commas = "Use commas for ledger exports.";
  for (const q of ["I propose we use tabs for ledger exports.", "Bob thinks ledger exports should use tabs.",
    "Reply to Bob:\n> Use tabs for ledger exports.", "Lint error:\nUse tabs for ledger exports.",
    "> Draft. Use tabs for ledger exports.", "~~~\nUse tabs for ledger exports.\n~~~",
    "Bob wrote: use tabs for ledger exports.", "Pat wants us to use tabs for ledger exports.",
    "error: use tabs for ledger exports.", "Decision:\nUse tabs for ledger exports.\nUse spaces for reports.",
    "Explain this commit message.\nSwitch ledger exports to tabs",
    "Check ledger exports. Use tabs for reports.", "If this works, use tabs for ledger exports.",
    "Use commas for ledger exports, not tabs.", "Looks good. Use tabs for ledger exports. Kiosk only."]) {
    await ask(q, ledger + tabs);
    assert.equal(memory.read(scope).facts.length, 0, q);
  }
  await ask("Looks good. From now on use tabs for ledger exports.", ledger + tabs);
  assert.equal(memory.read(scope).facts[0].text, tabs);
  const replacement = "We no longer use tabs for ledger exports, we use commas.";
  await ask(replacement, "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts[0].text, tabs);
  await ask(replacement, ledger + commas);
  assert.equal(memory.read(scope).facts[0].text, commas);
  await ask("Change ledger exports to use tabs, not commas.", ledger + tabs);
  assert.equal(memory.read(scope).facts[0].text, tabs);
  for (const q of ["Drop the ledger exports table.", "We dropped the ledger exports feature.",
    "Drop the ledger export rule. Now use commas.",
    "Commit message:\nDrop the ledger export rule."]) {
    assert.match(await ask(q, "Remove|ledger-exports"), /Use tabs for ledger exports/);
    assert.equal(memory.read(scope).facts[0]?.text, tabs, q);
  }
  await ask("Drop the old ledger export rule. Now fix the failing test.", "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts.length, 0);
  await ask("Decision: use tabs for ledger exports.", ledger + tabs);
  assert.equal(memory.read(scope).facts[0].text, tabs);
  await ask("Rule: ledger exports must use commas.", ledger + commas);
  assert.equal(memory.read(scope).facts[0].text, commas);
  for (const reason of ["it's still needed.", "it's outdated. Use tabs instead."]) {
    await ask("Forget the ledger export rule, " + reason, "Remove|ledger-exports");
    assert.equal(memory.read(scope).facts[0]?.text, commas);
  }
  await ask("Forget the ledger export rule, it's outdated.", "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts.length, 0);
  const utc = "All timestamps should be in UTC.";
  await ask(utc, "Decision|timestamps|" + utc);
  assert.equal(memory.read(scope).facts[0].text, utc);
  const local = "Use compact interfaces only for the kiosk.";
  await ask("Use compact interfaces only for the kiosk, not the desktop app.", "Decision|ui-density|" + local);
  assert.equal(memory.read(scope).facts[0].text, local);
});

test("receipt, summary and stale source are independent from exact outbound context", async t => {
  const { panel, memory, settings, gateway, run, sent, fresh, scope, store, events } = await memorySetup(t);
  const file = path.join(scope.folder, "rows.txt");
  fs.writeFileSync(file, "notes");
  const fact = "Ledger exports use semicolons.", finding = "Ledger exports include timestamps.";
  memory.write(scope, memory.read(scope), { next: { topic: "ledger-format", kind: "Decision", text: fact, source: null, updated: 1 } });
  memory.write(scope, memory.read(scope), { next: { topic: "ledger-notes", kind: "Finding", text: finding, source: snapshot(scope, file, 1), updated: 2 } });
  const send = () => run({ type: "send", text: "Check ledger exports.", chatId: panel.chat.id });
  const count = (/** @type {string} */ value) => JSON.stringify(sent.at(-1)).split(value).length - 1;
  const stream = gateway._streamOnce;
  for (const assist of [false, true]) {
    settings.assistModels = assist ? ["model-a"] : [];
    fresh();
    gateway.checkRoute = () => { throw new Error("cancel before transport"); };
    const start = sent.length;
    await send();
    assert.equal(sent.length, start);
    assert.equal(panel.chat.messages[0].meta.recall.matches.length, 2);
    delete gateway.checkRoute;
    gateway._streamOnce = async (/** @type {any[]} */ ...args) => ({ ...await stream(...args), content: fact, finishReason: "stop" });
    await send();
    assert.equal(count(fact), 1);
    gateway._streamOnce = stream;
    await send();
    assert.equal(count(fact), 2, "one quote and one authoritative row with scope and version");
    gateway._streamOnce = gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
      sent.push(JSON.parse(String(body)));
      return { content: "Short recap.", calls: [], finishReason: "stop" };
    };
    const task = panel.beginRun(panel.chat);
    await panel.executeRun(task, () => task.engine.compactNow(panel.chat));
    assert.equal(panel.chat.compaction?.summary, "Short recap.");
    assert.equal(count(finding), 0);
    assert.equal(count("memory_commit"), 0);
    gateway._streamOnce = stream;
    await send();
    assert.equal(count("Short recap."), 1);
    assert.equal(count(fact), 1, "pre-cut quote and receipt no longer count");
    assert.equal(count(finding), 1);
  }
  settings.assistModels = [];
  settings.maxRounds = 3; // Mixed call, retry of the read, then the answer.
  fresh();
  panel.toolsFor = () => ({ needsApproval: () => null, approvalStamp: () => null });
  const host = panel.host.bind(panel);
  panel.host = (/** @type {any} */ r) => Object.assign(host(r), {
    runTool: async () => { fs.writeFileSync(file, "changed"); return { output: "other", summary: "Read" }; },
    settleEdits: async () => [],
  });
  const start = sent.length;
  gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    await stream(...args);
    const read = { id: "read", name: "read_file", arguments: '{"path":"other.txt"}' };
    if (sent.length === start + 1) return { content: "", finishReason: "tool_calls",
      calls: [read, { id: "lookup", name: "memory_search", arguments: '{"query":"ledger"}' }] };
    return sent.length === start + 2 ? { content: "", calls: [read], finishReason: "tool_calls" } :
      { content: "Done." + commitLine(sent.at(-1).messages, "Decision|ledger-format|Ledger exports use pipes."), calls: [], finishReason: "stop" };
  };
  await run({ type: "send", text: "Use pipes for ledger exports.", chatId: panel.chat.id });
  assert.equal(sent.length, start + 3);
  assert.match(JSON.stringify(sent.at(-2)), /Nothing ran.*memory call alone/);
  assert.ok(JSON.stringify(sent.at(-2)).includes(finding), "the mixed read did not run");
  assert.equal(count(finding), 0);
  assert.equal(count(fact), 1);
  assert.ok(sent.at(-1).messages.at(-1).content.includes(fact));
  assert.ok(!panel.chat.messages.some((/** @type {any} */ m) => m.content.includes(fact)));
  assert.equal(memory.read(scope).facts[0].text, "Ledger exports use pipes.");
  assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY|include timestamps|semicolons/);
  assert.equal(events.filter(e => e.type === "error").length, 2);
});

test("automatic learning and fresh recall across lanes, scope, correction and Forget", async t => {
  const { memory, panel, scope, project, ask, fresh, settings, store, ui, events } = await memorySetup(t);
  const fact = "Ledger exports use semicolons.";
  assert.doesNotMatch(await ask("Use semicolons for ledger exports.", "Decision|ledger-exports|" + fact), /private-finding/);
  assert.equal(memory.read(scope).facts[0]?.text, fact);
  assert.equal(events.filter(e => e.type === "delta").map(e => e.text).join(""), "Done.");
  assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY/);
  fresh(project);
  assert.doesNotMatch(await ask("Implement ledger exports."), /semicolons|SOLDER_MEMORY/);
  const b = fresh();
  settings.assistModels = ["model-a"];
  Object.assign(settings, { assistSessionBlock: "session" });
  assert.doesNotMatch(await ask("Fix the login form."), /semicolons/);
  const wire = await ask("Use commas for ledger exports.", "Decision|ledger-exports|Ledger exports use commas.");
  assert.match(wire, /semicolons/);
  assert.doesNotMatch(wire, /private-finding/);
  assert.equal(memory.read(scope).facts.length, 1);
  assert.doesNotMatch(store.text(b.id) || "", /semicolons|SOLDER_MEMORY/);
  assert.match(await ask("Check ledger exports."), /Ledger exports use commas/);
  const forgotten = memory.read(scope);
  memory.write(scope, forgotten, { old: forgotten.facts[0] });
  assert.doesNotMatch(await ask("Check ledger exports."), /session_id|Ledger exports use commas/);
  assert.equal(ui.store.list(scope)[0].text, marker);
  await ask("Check ledger exports.", "Decision|ledger-exports|Ledger exports probably use commas.");
  await ask("Check ledger exports.", "Finding|ledger-exports|Ledger exports use commas.|unread.md");
  await ask("Check ledger exports.", "Decision|ledger-exports|Ledger exports owned by name@example.test.");
  await ask("Check ledger exports.", "Decision|ledger-exports|Ledger exports require " + "a7Vr5YXh".repeat(6));
  assert.deepEqual(memory.read(scope).facts, []);
  const script = "Use Invoke-ActiveDirectorySlowConnectionSync from src/services/active-directory/ldap-queries.ps1 for slow connections.";
  await ask("Use this script for slow connections.", "Decision|active-directory-slow-connection-ldap|" + script);
  assert.equal(memory.read(scope).facts[0]?.text, script);
});

test("upgrade, reopen, repair and index both memory levels beyond 40 without losing early or late observations", async t => {
  const { panel, ui, scope, memory, fresh, ask, requests, pick } = await meaningSetup(t, () => [0, 1]);
  const personal = { key: "personal" };
  const endpoint = memory.route(panel.chat).endpoint;
  const meaning = memory.search.config(endpoint)?.grant;
  ui.store.withDB(db => {
    db.exec("DELETE FROM memory_settings; CREATE TABLE automatic(scope TEXT PRIMARY KEY,rev TEXT,turns INTEGER,data BLOB) STRICT");
    for (const key of [scope.key, personal.key]) {
      const prefix = key === scope.key ? "local" : "profile";
      const facts = Array.from({ length: 40 }, (_, i) => ({ topic: prefix + i, kind: "Decision", source: null,
        text: "Use " + prefix + i + " for samples.", updated: 1 + i, pinned: !i }));
      const data = Buffer.from(JSON.stringify({ endpoint, meaning, grant: prefix, facts }));
      db.prepare("INSERT INTO automatic VALUES (?,?,?,?)").run(key, "old-" + digest(data), 3, data);
    }
  });
  const reopened = new KnowledgeUI(api, panel, () => {}).memory;
  assert.equal(reopened.read(scope).turns, 3);
  assert.ok(reopened.read(personal).facts.at(-1)?.pinned);
  await ask("Use TSV for invoicing.", "Decision|invoicing|Invoices use TSV.");
  await ask("I prefer explanations with short examples.", "Personal|examples");
  assert.equal(memory.read(scope).facts.length, 41);
  assert.equal(memory.read(personal).facts.length, 41);
  fresh();
  assert.match(await ask("Check local0 and profile0."), /local0 for samples/);
  assert.match(await ask("Check invoicing and examples."), /Invoices use TSV/);
  assert.deepEqual(requests.map(a => a.length), [33, 33, 19, 1]);
  assert.equal(new Set(requests.flatMap(a => a.slice(1))).size, 82);
  await pick(true, "profile0", "Correct", "I prefer compact interfaces with short comments.");
  await ask("I prefer concise explanations with short examples.", "Personal|examples");
  assert.match(reopened.read(personal).facts[0].text, /concise explanations/);
  await ask("I prefer short replies.", "Personal|replies");
  await ask("Use CRLF for scripts.", "Decision|scripts|Scripts require CRLF.");
  assert.equal(reopened.read(personal).facts.length, 42);
  assert.equal(reopened.read(scope).facts.length, 42);
  const damaged = memory.read(scope).facts[2];
  ui.store.withDB(db => db.prepare("UPDATE memory_items SET data=x'00' WHERE scope=? AND id=?").run(scope.key, damaged.id || ""));
  assert.equal(memory.read(scope).damaged.length, 1);
  fresh();
  assert.match(await ask("Check the invoicing choice."), /Invoices use TSV/);
  await pick(false, "damaged", "Forget");
  await pick(false, "toggle");
  assert.equal(memory.read(scope).damaged.length, 0);
  assert.equal(memory.read(scope).endpoint, "");
  assert.equal(ui.store.list(scope)[0].text, marker);
});

test("active maintenance needs a specific reversal and honors user edits, scope and late Forget", async t => {
  const { ask, scope, fresh, panel, memory, pick, project } = await meaningSetup(t);
  await pick(true, "toggle", "Enable");
  await ask("I prefer compact interfaces.", "Personal|interface");
  await ask("Ledger exports use tabs.", "Decision|ledger-exports|Ledger exports use tabs.");
  const initial = memory.read(scope).facts[0];
  fresh();
  await ask("Check ledger exports.", "Remove|ledger-exports");
  assert.match(panel.chat.messages[0].meta.recall.change, /Skipped/);
  await ask("Ledger exports now use commas.", "Decision|ledger-exports|Ledger exports use commas.");
  const corrected = memory.read(scope).facts[0];
  assert.equal(corrected.id, initial.id);
  assert.notEqual(corrected.rev, initial.rev);
  await ask("We no longer use compact interfaces here.", "RemovePersonal|interface");
  await ask("Across my workspace I no longer prefer compact interfaces.", "RemovePersonal|interface");
  assert.equal(memory.read({ key: "personal" }).facts.length, 1);
  fresh(project);
  assert.match(await ask("Which interfaces?"), /compact interfaces/);
  await ask("Across my work I no longer prefer compact interfaces.", "RemovePersonal|interface");
  assert.equal(memory.read({ key: "personal" }).facts.length, 0);
  for (const prefix of ["Across all of my projects", "Across all my workspaces"]) {
    await ask(prefix + " I use Windows PowerShell 5.1.", "Personal|powershell");
    fresh();
    await ask(prefix + " I no longer use Windows PowerShell 5.1.", "RemovePersonal|powershell");
    assert.equal(panel.chat.messages[0].meta.recall.change, "Personal removed");
    assert.equal(memory.read({ key: "personal" }).facts.length, 0);
  }
  await ask("Ledger imports use UTF-8.", "Decision|ledger-imports|Ledger imports use UTF-8.");
  for (const text of [
    "We no longer use ledger imports.", "We no longer use commas for ledger imports.", "Drop the ledger rule.",
    "Forget the ledger rule, it's outdated.",
    'The old doc says "We no longer use ledger exports." Check whether that is accurate.',
    "Suppose we stopped using ledger exports. What would break?", "For example, we retired ledger exports.",
    "We have not retired ledger exports.", "Have we retired ledger exports?",
  ]) {
    fresh();
    assert.match(await ask(text, "Remove|ledger-exports"), /Ledger exports use commas/);
    assert.match(panel.chat.messages[0].meta.recall.change, /Skipped/);
    assert.ok(memory.read(scope).facts.some(f => f.rev === corrected.rev), text);
  }
  fresh();
  await ask("We no longer use commas for ledger exports, use pipes instead.",
    "Decision|ledger-exports|Ledger exports use pipes.");
  assert.equal(memory.read(scope).facts.find(f => f.id === corrected.id)?.text, "Ledger exports use pipes.");
  fresh();
  await ask("We no longer use pipes for ledger exports.", "Remove|ledger-exports");
  assert.equal(panel.chat.messages[0].meta.recall.change, "Project removed");
  assert.deepEqual(memory.read(scope).facts.map(f => f.topic), ["ledger-imports"]);
  await pick(false, "ledger-imports", "Forget");
  fresh();
  assert.doesNotMatch(await ask("Check ledger exports."), /Ledger exports use/);
  await ask("Ledger exports use tabs.", "Decision|ledger-exports|Ledger exports use tabs.");
  await ask("We retired ledger exports.", "Remove|ledger-exports", () => pick(false, "ledger-exports", "Correct", "Ledger exports use spaces."));
  await ask("We retired ledger exports.", "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts[0].text, "Ledger exports use spaces.");
  await ask("Use tabs again for ledger exports.", "Decision|ledger-exports|Ledger exports use tabs.", () => pick(false, "ledger-exports", "Forget"));
  assert.equal(memory.read(scope).facts.length, 0);
});

test("meaning has separate grants, scoped inputs, reusable vectors, fresh paraphrases and inspectable reasons", async t => {
  const { pick, panel, fresh, project, ask, requests, usage, settings, scope, memory, store } = await meaningSetup(t);
  const ldap = "Use LDAP queries over slow connections.", pref = "I prefer compact interfaces.";
  const vpn = "How do we fetch domain accounts on a sluggish VPN?", layout = "What screen density suits me?";
  await pick(true, "toggle", "Enable");
  await ask(pref, "Personal|interface");
  await ask(ldap, "Decision|directory-lookup|" + ldap);
  const file = path.join(scope.folder, "fixture.js");
  fs.writeFileSync(file, "before");
  const local = memory.read(scope);
  local.facts.push({ topic: "repair-guide", kind: "Finding", text: "The repair routine uses a saved journal.",
    updated: Date.now(), source: snapshot(scope, file, 1) });
  memory.write(scope, local, { next: local.facts.at(-1) });
  fs.writeFileSync(file, "changed");
  fresh();
  assert.doesNotMatch(await ask(vpn + " " + layout), /LDAP|compact interfaces/);
  assert.deepEqual(requests, []);
  await pick(false, "meaning", "Enable meaning");
  const b = fresh();
  const wire = await ask(vpn);
  assert.match(wire, /LDAP queries/);
  assert.deepEqual(requests, [[vpn, ldap]]);
  assert.equal(usage.used(), 31);
  assert.doesNotMatch(store.text(b.id) || "", /LDAP queries/);
  const detail = t.mock.method(memory.ui.api.window, "showInformationMessage");
  await panel.onMessage({ type: "memoryMatches", chatId: b.id, index: 0 });
  assert.match(JSON.stringify(detail.mock.calls[0].arguments), /Project.*meaning 1\.00.*LDAP queries/);
  assert.doesNotMatch(await ask("Should we rotate a bitmap?"), /LDAP queries|compact interfaces/);
  assert.deepEqual(requests[1], ["Should we rotate a bitmap?"]);
  await pick(true, "meaning", "Enable meaning");
  settings.assistModels = ["model-a"];
  Object.assign(settings, { assistSessionBlock: "session" });
  fresh(project);
  assert.match(await ask(layout), /compact interfaces/);
  assert.deepEqual(requests.at(-1), [layout, pref]);
  assert.doesNotMatch(await ask(vpn), /LDAP queries|session_id/);
  assert.deepEqual(requests.at(-1), [vpn]);
  await pick(true, "pause");
  assert.doesNotMatch(await ask(layout), /compact interfaces/);
  assert.equal(requests.length, 4);
  fresh();
  await pick(false, "directory-lookup", "Correct", "LDAP queries use paging.");
  const long = vpn + " additional context".repeat(150);
  assert.match(await ask(long), /LDAP queries use paging/);
  assert.deepEqual(requests.at(-1), [long.slice(0, 2000), "LDAP queries use paging."]);
  await pick(false, "directory-lookup", "Forget");
  assert.doesNotMatch(await ask(vpn), /LDAP queries|session_id/);
  assert.deepEqual(requests.at(-1), [vpn]);
  panel.chat = b;
  await panel.onMessage({ type: "memoryMatches", chatId: b.id, index: 0 });
  assert.match(JSON.stringify(detail.mock.calls.at(-1)?.arguments), /Changed or unavailable/);
  fresh();
  const many = memory.read(scope);
  for (const topic of ["one", "two", "three", "four"]) many.facts.push({
    topic, text: "LDAP uses format " + topic, kind: "Decision", updated: Date.now(), source: null,
  });
  many.facts.push({ topic: "status", text: "E099 indicates overload.", kind: "Decision", updated: Date.now(), source: null });
  for (const next of many.facts.filter(f => !f.id)) memory.write(scope, many, { next });
  const capped = await ask("E099 " + vpn);
  assert.match(capped, /E099 indicates overload/);
  assert.equal(panel.chat.messages[0].meta.recall.matches.length, 3);
});

test("a comparable project decision precedes higher cosine preferences on the wire and in the chip", async t => {
  const question = "How much breathing room and detail should we give the screen?";
  const local = "Keep dashboard cards airy with generous padding.", weak = "Keep exports zipped.";
  const prefs = ["I prefer compact interfaces.", "I prefer brief replies.", "I prefer short inline examples."];
  const weights = new Map([[local, 0.80], [weak, 0.15], [prefs[0], 0.95], [prefs[1], 0.90], [prefs[2], 0.85]]);
  const { panel, settings, ask, fresh, pick, ui } = await meaningSetup(t, text => {
    const score = weights.get(text) ?? 1;
    return [score, Math.sqrt(1 - score * score)];
  });
  await pick(true, "toggle", "Enable");
  await ask(local, "Decision|dashboard-padding|" + local);
  await ask(weak, "Decision|exports|" + weak);
  await ask(prefs[0], "Personal|interface");
  await pick(false, "meaning", "Enable meaning");
  await pick(true, "meaning", "Enable meaning");
  const modal = t.mock.method(ui.api.window, "showInformationMessage");
  for (const count of [1, 3]) {
    if (count === 3) {
      await ask(prefs[1], "Personal|replies");
      await ask(prefs[2], "Personal|examples");
      settings.assistModels = ["model-a"];
    }
    fresh();
    const wire = await ask(question);
    await panel.onMessage({ type: "memoryMatches", chatId: panel.chat.id, index: 0 });
    for (const output of [wire, JSON.stringify(modal.mock.calls.at(-1)?.arguments)]) {
      const selected = [...weights.keys()].filter(text => output.includes(text));
      assert.deepEqual(selected.sort((a, b) => output.indexOf(a) - output.indexOf(b)), [local, ...prefs.slice(0, Math.min(count, 2))]);
    }
  }
  fresh();
  const lexical = await ask("Which compact interfaces suit us?");
  assert.ok(lexical.includes(prefs[0]) && lexical.indexOf(prefs[0]) < lexical.indexOf(local));
});

test("meaning falls back to keywords on budget, model change, malformed or late responses and yields to Stop", async t => {
  const { ask, panel, pick, fresh, gateway, requests, run, sent, memory, ui } = await meaningSetup(t);
  const question = "Where is ERR_920?", answer = /ERR_920 uses retry/;
  await ask("ERR_920 uses retry.", "Decision|recovery|ERR_920 uses retry.");
  await pick(false, "meaning", "Enable meaning");
  fresh();
  panel.tools.embedBudgetSetting = () => 0;
  assert.match(await ask(question), answer);
  panel.tools.embedBudgetSetting = () => 3000;
  const normal = panel.memoryModel;
  for (const model of ["", "embed-b"]) {
    panel.memoryModel = () => model && { model, floor: 0.6 };
    assert.match(await ask(question), answer);
  }
  panel.memoryModel = normal;
  await ask("Do not share this. " + question);
  await ask("My password is synthetic.");
  assert.deepEqual(requests, []);
  gateway._request = async () => ({ status: 200, headers: {}, text: '{"data":[]}' });
  assert.match(await ask(question), answer);
  const stalled = Promise.withResolvers();
  const active = Promise.withResolvers();
  gateway._request = async (/** @type {string} */ _url, /** @type {Buffer} */ _body, /** @type {AbortSignal} */ signal) => { active.resolve(signal); return stalled.promise; };
  const before = sent.length;
  const pending = run({ type: "send", chatId: panel.chat.id, text: question });
  const signal = await active.promise;
  panel.runs.get(panel.chat.id).engine.stop();
  await pending;
  assert.ok(signal.aborted);
  assert.equal(sent.length, before);
  const peer = memoryControls(new KnowledgeUI(api, panel, () => {}));
  gateway._request = async () => {
    await peer(false, "meaning");
    return { status: 200, headers: {}, text: '{"data":[{"embedding":[1]},{"embedding":[1]}]}' };
  };
  fresh();
  assert.doesNotMatch(await ask("Why did it fail?"), answer);
  assert.equal(ui.store.withDB(db => db.prepare("SELECT count(*) AS n FROM memory_vectors").get()?.n), 0);
  assert.equal(memory.pending, undefined);
});

test("profile preferences travel to a new project, yield to written and local rules, and retire from existing sessions", async t => {
  const { panel, scope, memory, settings, ask, fresh, project } = await memorySetup(t);
  const pick = memoryControls(panel.knowledge);
  const shell = "I'm on Windows PowerShell 5.1.";
  const query = "Which PowerShell version should run the utility?";
  await ask(shell, "Personal|powershell");
  fresh(project);
  assert.doesNotMatch(await ask(query), /PowerShell 5\.1/);
  fresh();
  await pick(true, "toggle", "Enable");
  await ask(shell, "Personal|powershell");
  await ask("I prefer compact interfaces.", "Personal|private-project-label");
  await ask("I prefer short replies.", "Personal|replies");
  await ask("I now prefer concise replies.", "Personal|replies");
  await ask("I prefer two spaces for this project.", "Personal|spaces");
  await ask("I prefer minimal menus. Only in this project.", "Personal|menus");
  await ask("We use LDAP for slow connections.", "Personal|ldap");
  await ask("Use src/local.ps1 in this project.", "Personal|local");
  await ask("I prefer concise examples. Do not remember this.", "Personal|examples");
  await ask("Use PowerShell 7.4 in this utility.", "Decision|shell-runtime|This tool needs PowerShell 7.4.");
  await ask("We use LDAP for slow connections.", "Decision|ldap-queries|Use LDAP for slow connections.");
  fresh();
  for (const text of ["Which PowerShell version?", "Which Windows PowerShell version?"]) {
    const here = await ask(text);
    assert.match(here, /needs PowerShell 7\.4/);
    assert.doesNotMatch(here, /PowerShell 5\.1/);
  }
  const combined = await ask("Check the utility PowerShell runtime, LDAP queries, UI layout and short replies.");
  assert.equal((combined.match(/\\"kind\\":\\"(?:Preference|Decision)\\"/g) || []).length, 3);
  assert.equal(memory.read(scope).facts.length, 2);

  const b = fresh(project);
  const there = await ask("Check the utility PowerShell runtime, LDAP queries, UI layout and short replies.");
  assert.match(there, /PowerShell 5\.1/);
  assert.match(there, /compact interfaces/);
  assert.match(there, /concise replies/);
  assert.doesNotMatch(there, /prefer short replies/);
  assert.doesNotMatch(there, /PowerShell 7\.4|slow connections|private-project-label|private-finding/);
  assert.doesNotMatch(await ask("LDAP queries, minimal menus, two spaces, local scripts and concise examples"), /minimal menus\.|two spaces for|local\.ps1|slow connections|prefer concise examples/);
  fixture.endpoint = base + "different";
  assert.doesNotMatch(await ask(query), /PowerShell 5\.1/);
  fixture.endpoint = base;
  const normal = panel.promptContext;
  panel.promptContext = () => ({ workspace: "synthetic", rules: "About Me: use PowerShell 7.3." });
  for (const text of ["Which PowerShell version?", "Which Windows PowerShell version?"]) {
    const written = await ask(text);
    assert.match(written, /PowerShell 7\.3/);
    assert.doesNotMatch(written, /PowerShell 5\.1/);
  }
  panel.promptContext = normal;
  settings.assistModels = ["model-a"];
  Object.assign(settings, { assistSessionBlock: "session" });
  assert.match(await ask(query), /PowerShell 5\.1/);
  assert.match(await ask(query), /session_id/);
  await pick(true, "powershell", "Correct", "I use Windows PowerShell 7.2.");
  assert.equal(panel.chat.id, b.id);
  const corrected = await ask(query);
  assert.match(corrected, /PowerShell 7\.2/);
  assert.doesNotMatch(corrected, /session_id|PowerShell 5\.1/);
  await ask("I now use Windows PowerShell 7.6.", "Personal|powershell");
  fresh(project);
  assert.match(await ask(query), /PowerShell 7\.2/); // Correct protects the entry.
  await pick(true, "pause");
  assert.doesNotMatch(await ask(query), /session_id|PowerShell 7\.2/);
  await pick(true, "pause");
  assert.match(await ask(query), /PowerShell 7\.2/);
  const peer = memoryControls(new KnowledgeUI(api, panel, () => {}));
  await ask("I now prefer detailed replies.", "Personal|replies", () => peer(true, "replies", "Forget"));
  fresh(project);
  assert.doesNotMatch(await ask("How should I format replies?"), /prefer (?:short|concise|detailed) replies/);
  assert.match(await ask(query), /PowerShell 7\.2/);
  await peer(true, "powershell", "Forget");
  assert.doesNotMatch(await ask(query), /session_id|PowerShell 7\.2/);
  await pick(true, "toggle");
  fresh();
  assert.doesNotMatch(await ask("Which UI layout?"), /compact interfaces/);
  assert.match(await ask("Which PowerShell runtime?"), /needs PowerShell 7\.4/);
});

test("subsystem mentions preserve decisions, file findings and the specific personal subject", async t => {
  const { panel, memory, scope, ask, fresh, project } = await memorySetup(t);
  await memoryControls(panel.knowledge)(true, "toggle", "Enable");
  await ask("I’m limited to Windows PowerShell 5.1.", "Personal|powershell");
  await ask("Across my work I prefer 2 spaces for indentation.", "Personal|indentation");
  await ask("Across my work I prefer explicit types in TypeScript.", "Personal|typescript");
  await ask("I prefer tabs in Acme.", "Personal|tabs");
  await ask("Use Windows CRLF line endings for batch scripts.", "Decision|windows-crlf|Use Windows CRLF line endings for batch scripts.");
  await ask("Use LDAP for Active Directory queries.", "Decision|directory-queries|Use LDAP for Active Directory queries.");
  const file = path.join(scope.folder, "preview.ps1");
  fs.writeFileSync(file, "# preview");
  const state = memory.read(scope);
  state.facts.push({ topic: "preview-helper", kind: "Finding", text: "The preview helper uses a deferred queue.",
    updated: Date.now(), source: snapshot(scope, file, 1) });
  memory.write(scope, state, { next: state.facts.at(-1) });
  const mention = "This Windows repository contains Active Directory scripts and a preview helper.";
  for (const context of [{ instructions: [{ path: "AGENTS.md", text: mention }] }, { rules: mention }]) {
    panel.promptContext = () => ({ workspace: "synthetic", ...context });
    fresh();
    const facts = await ask("Check Active Directory queries and the preview helper.");
    assert.match(facts, /Use LDAP for Active Directory/);
    assert.match(facts, /preview helper uses a deferred queue/);
    for (const question of ["Which PowerShell version?", "Which Windows PowerShell version?"]) {
      const wire = await ask(question);
      assert.match(wire, /limited to Windows PowerShell 5\.1/);
      assert.doesNotMatch(wire, /Windows CRLF/);
    }
  }
  fresh(project);
  const wire = await ask("Which Windows PowerShell version, indentation and TypeScript types? Are tabs allowed?");
  assert.match(wire, /limited to Windows PowerShell 5\.1/);
  assert.match(wire, /2 spaces for indentation/);
  assert.match(wire, /explicit types in TypeScript/);
  assert.doesNotMatch(await ask("Which tabs should I prefer?"), /tabs in Acme/);
});

test("one scoped review can recover and correct personal preferences only with separate consent", async t => {
  const { panel, memory, settings, gateway, ask, fresh, project } = await memorySetup(t);
  const pick = memoryControls(panel.knowledge);
  const peer = memoryControls(new KnowledgeUI(api, panel, () => {}));
  settings.assistModels = ["model-b"];
  panel.models = [{ id: "model-b" }];
  panel.listedClient = gateway;
  const approve = ["review", "model-b", "Confirm unbilled"];
  await pick(false, ...approve);
  await pick(true, "toggle", "Enable");
  const reviews = /** @type {string[]} */ ([]);
  let answer = "PERSONAL 1 interface";
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    const request = JSON.parse(String(body));
    assert.equal(request.model, "model-b");
    reviews.push(request.messages[0].content);
    return { content: answer, finishReason: "stop", calls: [] };
  };
  const jobs = t.mock.method(memory, "review");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cycle = async (/** @type {number} */ remaining) => {
    for (let i = 0; i < remaining; i++) await ask("Unrelated task.");
    t.mock.timers.tick(2000);
    await jobs.mock.calls.at(-1)?.result.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
  };
  await ask("I prefer compact interfaces.");
  await ask("We use LDAP in our utility.");
  await cycle(3);
  assert.equal(reviews.length, 1);
  assert.doesNotMatch(reviews[0], /compact interfaces/);
  await ask("I prefer short answers."); // Three turns under the previous grant
  await ask("Unrelated task.");
  await ask("Unrelated task.");
  await pick(true, ...approve);
  await ask("I prefer compact interfaces. Keep it to this project.", "Personal|interface");
  await ask("I prefer slim menus. That is for this repo. Can you check the layout?");
  assert.equal(memory.pending, undefined);
  await ask("I prefer dark themes. Don't use this elsewhere.");
  await ask("I prefer roomy interfaces. Can you adjust this layout?");
  await ask("We use LDAP in our utility.");
  answer = "PERSONAL 2 interface";
  await cycle(0);
  assert.equal(reviews.length, 2);
  assert.match(reviews[1], /roomy interfaces/);
  assert.doesNotMatch(reviews[1], /short answers|adjust this layout|compact interfaces|slim menus|dark themes/);
  fresh(project);
  const question = "Which UI layout should we use?";
  const recalled = await ask(question);
  assert.match(recalled, /roomy interfaces/);
  assert.doesNotMatch(recalled, /LDAP|compact interfaces/);
  await ask("I prefer spacious interfaces.");
  await ask("We use a local asset pipeline.");
  answer = "PERSONAL 1 interface";
  await ask("I prefer slim menus. Kiosk only.");
  await ask("I prefer kiosk-only compact interfaces.");
  await cycle(0);
  assert.equal(reviews.length, 3);
  assert.doesNotMatch(reviews[2], /LDAP|asset pipeline|private-finding|slim menus|kiosk/);
  fresh(project);
  const corrected = await ask(question);
  assert.match(corrected, /spacious interfaces/);
  assert.doesNotMatch(corrected, /roomy interfaces/);
  panel.models = [];
  await ask("I prefer minimal interfaces.");
  await cycle(3);
  assert.equal(reviews.length, 3);
  panel.models = [{ id: "model-b" }];
  await ask("I prefer minimal interfaces.");
  const reply = gateway._wholeOnce;
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    await peer(true, "interface", "Forget");
    return reply(body);
  };
  await cycle(4);
  assert.equal(reviews.length, 4);
  fresh();
  assert.doesNotMatch(await ask(question), /prefer (?:spacious|minimal) interfaces/);
});

test("paused review setup and a sibling memory change during gateway cooldown", async t => {
  const { panel, memory, scope, gateway, settings, ask, run, fresh, sent, events } = await memorySetup(t);
  t.mock.method(api.window, "showQuickPick", (/** @type {any[]} */ rows) => {
    assert.ok(rows.some(r => r.action === "toggle"));
    assert.ok(!rows.some(r => r.action === "review"));
  });
  Object.assign(settings, { readOnly: true });
  await memory.open(memory.ui.choices(panel.chat, true)[0]);
  Object.assign(settings, { readOnly: false });
  fixture.endpoint = base + "changed";
  await memory.open(memory.ui.choices(panel.chat, true)[0]);
  fixture.endpoint = base;
  await ask("Use tabs for ledger exports.", "Decision|ledger-format|Ledger exports use tabs.");
  fresh();
  gateway._waitCooldown = async () => {
    const peer = memory.read(scope);
    memory.write(scope, peer, { next: { kind: "Decision", topic: "dates", text: "Show dates in UTC.", updated: Date.now(), source: null } });
  };
  const wire = await ask("Use orange buttons for ledger exports.", "Decision|button-style|Use orange buttons.");
  assert.match(wire, /Ledger exports use tabs/);
  assert.deepEqual(memory.read(scope).facts.map(f => f.topic).sort(), ["button-style", "dates", "ledger-format"]);
  for (const recalled of [true, false]) {
    fresh();
    gateway._waitCooldown = async () => {
      const peer = memory.read(scope);
      if (recalled) memory.write(scope, peer, { old: peer.facts.find(f => f.topic === "ledger-format") });
      else { peer.endpoint = ""; memory.write(scope, peer); }
    };
    await run({ type: "send", chatId: panel.chat.id, text: recalled ? "Check ledger exports." : "Check the buttons.", knowledge: "" });
    assert.equal(sent.length, 2, "retired context or consent must still abort");
    assert.match(events.findLast(e => e.type === "error")?.message, /Resume/);
  }
});

test("five-turn Assist review learns and corrects missed decisions, consolidates and yields to foreground work", async t => {
  const { panel, gateway, memory, scope, settings, ask, fresh, project } = await memorySetup(t);
  settings.assistModels = ["model-b"];
  panel.models = [{ id: "model-b" }];
  panel.listedClient = gateway;
  await ask("Our ledger exports use pipes."); // Before review consent
  assert.equal(memory.read(scope).turns, 0);
  const choices = [1, 0];
  t.mock.method(api.window, "showQuickPick", (/** @type {any[]} */ items) => items[choices.shift() ?? -1]);
  t.mock.method(api.window, "showWarningMessage", () => "Confirm unbilled");
  await memory.open(memory.ui.choices(panel.chat, true)[0]);
  assert.equal(memory.read(scope).reviewModel, "model-b");
  const reviews = /** @type {any[]} */ ([]);
  const jobs = t.mock.method(memory, "review");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answer = "SAVE 1 ledger-exports";
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    reviews.push(JSON.parse(String(body)));
    if (reviews.length === 1 && answer === "SAVE 1 ledger-exports") memory.write(scope, memory.read(scope), {
      next: { kind: "Decision", topic: "dates", text: "Show dates in UTC.", updated: Date.now(), source: null },
    });
    return { content: answer, finishReason: "stop", calls: [] };
  };
  const cycle = async (n = 5) => {
    for (let i = 0; i < n; i++) await ask("Unrelated synthetic task.");
    assert.ok(memory.pending);
    const before = jobs.mock.callCount();
    t.mock.timers.tick(2000);
    assert.equal(jobs.mock.callCount(), before + 1);
    await jobs.mock.calls.at(-1)?.result.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
  };
  const decision = "Our ledger exports should have `semicolons`.";
  await ask("Looks good. " + decision + "\nCan you check the implementation?");
  await ask("Use the fallback format. Do not remember this.");
  assert.equal(memory.read(scope).facts.length, 0); // No foreground proposal
  panel.attachments.push({ kind: "paste", id: "attached", text: "Use pasted settings.", lines: 1 });
  await ask("Use attached settings.");
  await ask("Use the account format. Contact name@example.test?");
  fresh(project);
  await ask("Use alternate project settings.");
  fresh();
  await ask("Reply to Bob:\n> Use spaces for reports.");
  await ask("Commit message:\nClean up.\nUse tabs for reports.");
  await ask("Bob wrote: use pipes for reports.");
  await cycle(0); // The opted-out message above neither contributes a candidate nor advances the clock.
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].model, "model-b");
  assert.equal(reviews[0].messages.length, 1);
  assert.match(JSON.stringify(reviews), /semicolons/);
  assert.doesNotMatch(JSON.stringify(reviews), /Looks good|reports|pipes|implementation|fallback format|alternate project|account|pasted|attached|private-finding|Unrelated synthetic|session_id|max_tokens/);
  const concurrent = memory.read(scope);
  assert.deepEqual(concurrent.facts.map(f => f.text), [decision, "Show dates in UTC."]);
  memory.write(scope, concurrent, { old: concurrent.facts[1] });
  fresh();
  assert.match(await ask("Check ledger exports."), /semicolons/);
  await ask("Tests passed; we now use tabs for ledger exports.");
  await ask("Explain this commit message.\nSwitch ledger exports to commas");
  await cycle(2);
  assert.match(JSON.stringify(reviews[1]), /semicolons/);
  assert.match(JSON.stringify(reviews[1]), /now use tabs/);
  assert.doesNotMatch(JSON.stringify(reviews[1]), /Tests passed|commit message|commas/);
  fresh();
  const corrected = await ask("Check ledger exports.");
  assert.match(corrected, /now use tabs/);
  assert.doesNotMatch(corrected, /semicolons/);
  assert.equal(memory.read(scope).facts.length, 1);

  answer = "NONE";
  reviews.length = 0;
  await ask("Use tabs for the ledger format.", "Decision|ledger-format|The ledger exports use tabs.");
  await cycle(3);
  assert.equal(memory.read(scope).facts.length, 2);
  assert.equal(reviews.length, 1);
  await cycle(); // No second review of identical evidence.
  assert.equal(reviews.length, 1);
  panel.models = [];
  await ask("Always use tabs for the ledger format.", "Decision|ledger-format|The ledger exports always use tabs.");
  await cycle(4);
  assert.equal(reviews.length, 1);
  panel.models = [{ id: "model-b" }];
  answer = "DROP 2 KEEP 1";
  for (let i = 0; i < 5; i++) await ask("Another task");
  const idle = memory.pending?.signal;
  await ask("Interrupt maintenance.");
  assert.ok(idle?.aborted);
  assert.equal(reviews.length, 1);
  const whole = gateway._wholeOnce;
  gateway._wholeOnce = async (/** @type {Buffer} */ body, /** @type {AbortSignal} */ signal) => {
    await panel.onMessage({ type: "stop", chatId: panel.chat.id });
    assert.ok(signal.aborted);
    return whole(body);
  };
  await cycle(4);
  assert.equal(reviews.length, 2);
  assert.equal(memory.read(scope).facts.length, 2);
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    const peer = memory.read(scope);
    memory.write(scope, peer, { old: peer.facts[1], next: { ...peer.facts[1], text: "Ledger exports use spaces." } });
    return whole(body);
  };
  await cycle();
  assert.equal(reviews.length, 3);
  assert.equal(memory.read(scope).facts[1].text, "Ledger exports use spaces.");
  gateway._wholeOnce = whole;
  await cycle();
  const distinct = memory.read(scope);
  assert.equal(distinct.facts.length, 2, "spaces and tabs are distinct even with a shared subject");
  memory.write(scope, distinct, { old: distinct.facts[1], next: { ...distinct.facts[1], text: "Ledger exports use tabs." } });
  await cycle();
  assert.equal(memory.read(scope).facts.length, 1);
  answer = "SAVE 1 ledger-format";
  await ask("Ledger exports must use commas.");
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    const peer = memory.read(scope);
    memory.write(scope, peer, { old: peer.facts[0] });
    return whole(body);
  };
  await cycle(4);
  assert.equal(reviews.length, 6);
  assert.deepEqual(memory.read(scope).facts, []); // Forget won while SAVE was in flight.
  const correctedByUser = memory.read(scope);
  correctedByUser.facts = [{ topic: "ledger-format", kind: "Decision", text: decision, pinned: true, updated: Date.now(), source: null }];
  memory.write(scope, correctedByUser, { next: correctedByUser.facts[0] });
  gateway._wholeOnce = whole;
  answer = "SAVE 1 new-ledger-format";
  await ask("Ledger exports must use commas.");
  await cycle(4);
  assert.doesNotMatch(JSON.stringify(reviews.at(-1)), /semicolons/);
  assert.deepEqual(memory.read(scope).facts.map(f => f.text), [decision]);

  const file = path.join(scope.folder, "sync.ps1");
  fs.writeFileSync(file, "# old");
  const stale = snapshot(scope, file, 1);
  fs.writeFileSync(file, "# new");
  const state = memory.read(scope);
  const finding = { topic: "sync-implementation", kind: "Finding", text: "Sync uses the Active Directory module for slow connections.",
    updated: 1, source: snapshot(scope, file, 1) };
  memory.write(scope, state, { old: state.facts[0] });
  memory.write(scope, state, { next: finding });
  for (let i = 0; i < 6; i++) memory.write(scope, state, { next: { ...finding, source: stale, topic: "stale-" + i, text: finding.text + i } });
  const ldap = "We use LDAP queries instead of the Active Directory module for slow connections.";
  const timeout = "Always set a 5 second timeout on LDAP queries over slow connections.";
  await ask(ldap + " Can you update sync.ps1?");
  await ask(timeout, "Decision|ldap-timeout|" + timeout); // Must not prune the earlier decision.
  answer = "SAVE 1 directory-queries";
  await cycle(3);
  const payload = JSON.stringify(reviews.at(-1));
  assert.match(payload, /sync-implementation/);
  assert.doesNotMatch(payload, /stale-|Can you update/);
  assert.deepEqual(memory.read(scope).facts.slice(0, 2).map(f => f.text), [ldap, timeout]);
  answer = "SAVE 1 alias-topic";
  await ask(ldap.toUpperCase());
  await cycle(4);
  assert.match(JSON.stringify(reviews.at(-1)), /WE USE LDAP/);
  assert.equal(memory.read(scope).facts.length, 9, "no case-only duplicate under a new topic");
  await ask(timeout.replace("5", "6"));
  await ask(timeout.replace("5", "7"), "Decision|ldap-timeout|" + timeout.replace("5", "7"));
  answer = "SAVE 1 ldap-timeout";
  await cycle(3);
  assert.equal(memory.read(scope).facts[0].text, timeout.replace("5", "7"), "newer foreground decision wins");
});
