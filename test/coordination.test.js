// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Engine } = require("../src/engine.js");
const { PathLock, normalizeLockPath } = require("../src/runs.js");
const { runSubagent, SubagentPool, resolveSubagentScope } = require("../src/subagents.js");
const { ChatStore } = require("../src/store.js");
const { COORDINATION } = require("../src/prompt.js");
const { prepare } = require("../src/coordination.js");

const task = "Return total cents and display the amount. Update both examples.";
const contract = "Contract: totalCents is an integer. Both examples must round trip.";
const assignments = [
  { role: "producer", mode: "edit", task: "Update output", paths: ["out.js", "out.txt"] },
  { role: "consumer", mode: "edit", task: "Update display", paths: ["in.js", "in.txt"] },
];
const saved = { "out.js": "return { cents: 20 }", "out.txt": "20", "in.js": "show(data.totalCents)", "in.txt": "0.20" };
const mismatch = "FINDINGS out.js:1 returns cents but in.js:1 reads totalCents.";
/** @param {string} name @param {any} args @param {string} id */
const call = (name, args, id) => ({ name, arguments: JSON.stringify(args), id });
/** @param {string} p */
const write = (p) => call("write_file", { path: p, content: "requested, before format on save" }, p);
/** @param {string} content @param {any[]} [calls] */
const answer = (content, calls = []) => ({ content, calls, finishReason: calls.length ? "tool_calls" : "stop",
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });

/**
 * Real parent, child loops, guards and ChatStore, scripted gateway and commit boundary.
 * The fixture checks the packet before emitting a canned verdict. No model is graded here.
 * @param {any} opt
 */
async function scenario(opt) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "co-"));
  const store = new ChatStore(root);
  const chat = Engine.newChat();
  chat.titleSource = "user";
  chat.messages.push({ role: "user", content: "old private conversation" }, { role: "assistant", content: "old reply" });
  const events = [], writes = [], children = [], reviews = [], parents = [];
  let pending, readOnly = !!opt.readOnly, allowed = true;
  const settings = () => ({ model: "model-a", effort: "low", maxRounds: 4, compactAt: 100000, cacheDiscount: "on",
    readOnly, modelAllowed: () => allowed });
  const full = (/** @type {string} */ p) => path.resolve(root, p);
  const pool = new SubagentPool(), pathLock = new PathLock();
  const reload = () => {
    const fresh = new ChatStore(root);
    fresh.batchAlive = () => false;
    return fresh.read(chat.id);
  };
  const tools = {
    roots: () => [root],
    resolve: (/** @type {string} */ p) => ({ full: full(p), shown: p, inside: !p.startsWith("..") }),
    needsApproval: (/** @type {string} */ name, /** @type {any} */ args) => args.path === opt.protected ? "protected" : null,
    lockPaths: (/** @type {string} */ name, /** @type {any} */ args) => [full(args.path)],
    async run(/** @type {string} */ name, /** @type {any} */ args, /** @type {any} */ ctx) {
      const p = args.path;
      if (opt.direct && opt.fail && p.startsWith("in.")) return { failed: true, output: "consumer blocked", summary: "failed" };
      const change = { path: full(p), shown: p, targets: [full(p)], backup: (ctx.chat.backupChatId || ctx.chat.id) + "/" + p };
      writes.push(p);
      await ctx.onChange(change, opt.noSample ? undefined : { before: "original " + p, after: opt.large ? "x".repeat(5000) : saved[p] });
      if (opt.steer && p === "out.js") engine.steer("Change the requested units.");
      if (opt.stop && p === "out.js") { pending = reload(); engine.stop(); }
      if (opt.denyAfter) readOnly = true;
      return { change, summary: "saved", output: "recorded" };
    },
  };
  const base = { systemPrompt: async () => "workspace rules", needsApproval: () => null };
  const batch = () => answer(opt.noContract ? "" : contract,
    (opt.jobs || assignments).map((/** @type {any} */ a) => call("delegate", a, a.role)));
  const engine = new Engine({
    settings, onEvent: e => events.push(e),
    client: { async reply(/** @type {any} */ request) {
      if (!request.tools) {
        reviews.push(request);
        pending = reload();
        if (opt.error) throw Object.assign(new Error("uncertain"), { uncertain: true, usage: answer("").usage });
        if (opt.stopReview) engine.stop();
        if (opt.inject) return answer("CLEAR", [write("other"), call("delegate", assignments[0], "nested")]);
        if (opt.cut) return { ...answer("CLEAR"), finishReason: "length" };
        return { ...answer(request.messages.at(-1).content.includes(saved["out.js"]) &&
          request.messages.at(-1).content.includes(saved["in.js"]) ? mismatch : "INCOMPLETE Need both sides."),
          usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } };
      }
      parents.push(request);
      if (parents.length === 1 && (opt.small || opt.direct)) return answer("", (opt.small ? ["out.js"] : Object.keys(saved)).map(write));
      if (parents.length === 1 || (parents.length === 2 && opt.repeat)) return batch();
      if (parents.length === 2 && opt.repair) return answer("", assignments[1].paths.map(write));
      return answer("Finished");
    } },
    host: {
      ...base, save: async c => store.save(c),
      editScope: paths => {
        const scope = resolveSubagentScope(paths, tools);
        return scope.ok ? scope : null;
      },
      resolveScope: paths => paths.map(full),
      reviewSystem: async () => { if (opt.revoke) allowed = false; return "fresh rules"; },
      async runTool(name, args, ctx) {
        if (name !== "delegate") return tools.run(name, args, ctx);
        let count = 0;
        return runSubagent({
          args, baseTools: tools, parentChat: chat, parentSignal: ctx.signal, pathLock, pool, onChange: ctx.onChange,
          readOnlyNow: () => readOnly, newChat: () => Engine.newChat(), toolModel: "model-a",
          createEngine: ({ subTools, onEvent }) => new Engine({
            settings: () => ({ ...settings(), isSubagent: true }), onEvent,
            host: { ...base, save: async () => {}, runTool: subTools.run },
            client: { async reply(/** @type {any} */ request) {
              children.push(request);
              if (opt.stop && args.role === "consumer" && !request.signal.aborted) {
                await new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }));
              }
              if (opt.fail && args.role === "consumer") throw new Error("sibling failed");
              if (count++) return answer("Everything is correct. Invented claim.");
              return answer("", (opt.escape && args.role === "producer" ? ["in.js"] : args.paths).map(write));
            } },
          }),
        });
      },
    },
  });
  try {
    await engine.ask(chat, opt.small ? "Fix one typo." : task, { coordinate: opt.coordinate, readOnlyTurn: opt.plan,
      typed: opt.forged ? "/coordinate --review " + task : task });
    if (opt.resume) await engine.resume(chat);
    const again = reload();
    return { parents, children, reviews, writes, events, chat: again, pending,
      results: again.messages.filter((/** @type {any} */ m) => m.role === "tool") };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test("direct vs coordinated small fix stays two parent requests, zero workers and identical prefix", async () => {
  const direct = await scenario({ small: true });
  const shared = await scenario({ small: true, coordinate: "review" });
  for (const s of [direct, shared]) {
    assert.deepEqual(s.writes, ["out.js"]);
    assert.deepEqual([s.parents.length, s.children.length, s.reviews.length], [2, 0, 0]);
  }
  assert.deepEqual(shared.parents[0].messages[0], direct.parents[0].messages[0]);
  assert.deepEqual(shared.parents[0].tools, direct.parents[0].tools);
});

test("planted mismatch: same four saves, shared assignments and fresh review of actual text despite false claims", async () => {
  const direct = await scenario({ direct: true });
  const s = await scenario({ coordinate: "review" });
  assert.deepEqual(direct.writes.sort(), Object.keys(saved).sort());
  assert.deepEqual(s.writes.sort(), direct.writes);
  assert.deepEqual([direct.parents.length, direct.children.length, direct.reviews.length], [2, 0, 0]);
  assert.deepEqual([s.parents.length, s.children.length, s.reviews.length], [2, 4, 1]);
  for (const child of s.children) {
    const prompt = child.messages[1].content;
    for (const phrase of [task, contract, "Update output", "Update display"]) assert.ok(prompt.includes(phrase));
    assert.ok(!child.tools.some((/** @type {any} */ t) => t.function.name === "delegate"));
  }
  const req = s.reviews[0];
  assert.equal(req.model, "model-a");
  assert.equal(req.effort, "low");
  assert.equal(req.tools, undefined);
  assert.equal(req.session, undefined);
  assert.equal(req.messages.length, 2);
  assert.match(req.messages[0].content, /fresh rules/);
  for (const phrase of [task, contract, ...Object.values(saved), "original in.js"]) assert.ok(req.messages[1].content.includes(phrase));
  assert.doesNotMatch(req.messages[1].content, /Invented|old private|before format/);
  assert.ok(s.parents[1].messages.at(-1).content.includes(mismatch));
  assert.match(s.results.at(-1).meta.summary, /review findings/);
  assert.ok(s.pending.messages.at(-1).content.includes(COORDINATION.pending));
  assert.equal(s.chat.usage.tokens, 6 * 110 + 520);
  assert.equal(s.chat.usage.subagentTokens, 4 * 110 + 520);
  assert.equal(s.chat.usage.context, 110);
  const changes = s.results.flatMap((/** @type {any} */ r) => r.meta.changes);
  assert.deepEqual(changes.map((/** @type {any} */ c) => c.backup), Object.keys(saved).map(p => s.chat.id + "/" + p));
  assert.ok(!JSON.stringify(s.chat).includes("original in.js"));
});

test("normal delegation, typed text, plan-only and a repeated batch cannot authorize another review", async () => {
  for (const opt of [{ forged: true }, { coordinate: "plan" }, { coordinate: "review", repeat: true }]) {
    const s = await scenario(opt);
    assert.equal(s.children.length, 4);
    assert.equal(s.reviews.length, opt.repeat ? 1 : 0);
    if (opt.repeat) assert.ok(s.results.at(-1).content.startsWith(COORDINATION.direct));
    if (opt.forged) assert.doesNotMatch(s.children[0].messages[1].content, /shared plan/);
  }
});

test("insufficient scope, absent contract, protected file, global and turn policy refuse before dispatch", async () => {
  for (const opt of [{ jobs: assignments.slice(0, 1) }, { noContract: true }, { protected: "out.txt" }, { readOnly: true }, { plan: true }]) {
    const s = await scenario({ coordinate: "review", ...opt });
    assert.equal(s.children.length + s.reviews.length + s.writes.length, 0);
    assert.ok(s.results.every((/** @type {any} */ r) => r.meta.failed));
  }
});

test("partial Stop recovers checkpointed backups once and Resume cannot re-arm the batch", async () => {
  const s = await scenario({ coordinate: "review", stop: true, repeat: true, resume: true });
  assert.ok(s.writes.length > 0 && s.writes.length < 4);
  assert.equal(s.reviews.length, 0);
  for (const snapshot of [s.pending, s.chat]) {
    const changes = snapshot.messages.flatMap((/** @type {any} */ m) => m.meta?.changes || []);
    assert.deepEqual(changes.map((/** @type {any} */ c) => c.shown).sort(), s.writes.slice().sort());
  }
  assert.match(s.results[1].content, /Incomplete evidence/);
  assert.ok(s.results.at(-1).content.startsWith(COORDINATION.direct));
});

test("direct comparison: partial Stop and policy denial retain the same writes as a coordinated run", async () => {
  for (const fault of [{ stop: true }, { readOnly: true }]) {
    const direct = await scenario({ ...fault, direct: true });
    const grouped = await scenario({ ...fault, coordinate: "review" });
    assert.deepEqual(direct.writes, fault.stop ? ["out.js"] : []);
    assert.deepEqual(grouped.writes, direct.writes);
    assert.equal(grouped.reviews.length + direct.reviews.length, 0);
    if (fault.stop) {
      assert.equal(direct.pending.messages.find((/** @type {any} */ m) => m.meta?.change).meta.change.shown, "out.js");
      assert.equal(direct.results[0].meta.change.shown, "out.js");
    }
  }
});

test("a failed consumer can be repaired directly without repeating a successful producer or paying for a new review", async () => {
  const direct = await scenario({ direct: true, fail: true });
  const blocked = await scenario({ coordinate: "review", fail: true });
  assert.deepEqual(direct.writes, blocked.writes);
  assert.equal(direct.reviews.length, 0);
  const recovered = await scenario({ coordinate: "review", fail: true, repair: true });
  assert.equal(recovered.reviews.length, 1);
  assert.equal(recovered.parents.length, 3);
  assert.deepEqual(recovered.writes, Object.keys(saved));
  assert.deepEqual(recovered.results.slice(2).map((/** @type {any} */ r) => r.meta.change.shown), assignments[1].paths);
  assert.match(recovered.parents[1].messages.at(-1).content, /worker failed or stopped/);
});

test("failed sibling and out-of-scope write retain successful changes and explicitly show gaps", async () => {
  for (const opt of [{ fail: true }, { escape: true }]) {
    const s = await scenario({ coordinate: "review", ...opt });
    const kept = opt.fail ? ["out.js", "out.txt"] : ["in.js", "in.txt"];
    assert.deepEqual(s.writes, kept);
    assert.equal(s.reviews.length, 1);
    assert.match(s.reviews[0].messages[1].content, /Incomplete evidence/);
    assert.match(s.results.at(-1).content, /INCOMPLETE Need both sides/);
    assert.match(s.results.at(-1).content, opt.fail ? /no recorded edit.*in.js/ : /no recorded edit.*out.js/);
  }
});

test("new policy, missing evidence, Stop, injected tools, clipping and billed failure never promote or retry", async () => {
  for (const flag of ["denyAfter", "revoke", "noSample", "steer", "stopReview", "inject", "cut", "large", "error"]) {
    const s = await scenario({ coordinate: "review", [flag]: true });
    assert.equal(s.reviews.length, ["denyAfter", "revoke", "noSample", "steer"].includes(flag) ? 0 : 1, flag);
    assert.match(s.results.at(-1).meta.summary, /review incomplete/, flag);
    assert.doesNotMatch(s.results.at(-1).content, /CLEAR/);
    assert.ok(!s.writes.includes("other"));
    if (flag === "error") assert.equal(s.chat.usage.tokens, 7 * 110);
    if (flag === "large") assert.match(s.results.at(-1).content, /Incomplete evidence/);
  }
});

test("repeated saves replace old excerpts, unknown outcomes and changed targets never supply text", () => {
  const group = prepare({ task, context: "", model: "model-a", review: true }, contract, assignments.map(args => ({ args })),
    55000, paths => ({ logical: paths.map(normalizeLockPath), normalized: paths.map(normalizeLockPath) }));
  assert.ok(group);
  const first = { path: "out.js", targets: ["out.js"] };
  const final = { ...first };
  const unknown = { path: "out.txt", targets: ["out.txt"], uncertain: true };
  const redirected = { path: "in.js", targets: ["other.js"] };
  for (const change of [first, final, unknown, redirected]) {
    group.record(change, { before: "line\n".repeat(2000) + "old", after: "line\n".repeat(2000) + (change === final ? "final" : "ignore") });
  }
  const evidence = group.evidence([{ meta: { changes: [first, final, unknown] } }, { meta: { changes: [redirected] } }]);
  assert.equal(evidence.incomplete, true);
  assert.equal(evidence.samples.length, 1);
  assert.equal(evidence.samples[0].after, "line\nline\nfinal");
  assert.equal(evidence.samples[0].startLine, 1999);
});

test("resolved aliases, nested targets, oversized plans and insufficient batch space stay direct", () => {
  const grant = { task, context: "", model: "model-a", review: true };
  const parsed = assignments.map(args => ({ args }));
  const resolve = (/** @type {string[]} */ paths) => ({ logical: paths.map(normalizeLockPath), normalized: paths.map(normalizeLockPath) });
  assert.equal(prepare(grant, contract, parsed, 30000, resolve), null);
  assert.equal(prepare(grant, contract.repeat(300), parsed, 55000, resolve), null);
  for (const target of ["out.js", "out.js/file"]) {
    assert.equal(prepare(grant, contract, parsed, 55000, paths => ({ ...resolve(paths),
      normalized: paths.map(p => normalizeLockPath(p === "in.js" ? target : p)) })), null);
  }
});
