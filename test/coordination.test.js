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
const { CONTEXT, COORDINATION } = require("../src/prompt.js");
const { prepare, review } = require("../src/coordination.js");
const { GatewayClient } = require("../src/gateway.js");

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
  if (opt.history) chat.messages.push(
    { role: "user", content: "previous personal finding", meta: { personalNote: true, images: [{ file: "prior.png", name: "prior" }] } },
    { role: "assistant", content: "old response" },
    { role: "user", content: "expired inspection", meta: { visualFrame: { visual: true, name: "card #1" } } },
    { role: "assistant", content: "old inspection response" });
  const events = [], writes = [], children = [], reviews = [], parents = [];
  let pending, readOnly = !!opt.readOnly, allowed = true, savedPending = false, switched = false, cooldowns = 0;
  const settings = () => ({ model: switched ? "model-b" : "model-a", effort: "low", maxRounds: 4, compactAt: 100000, cacheDiscount: "on",
    readOnly, modelAllowed: () => allowed, allowDelegate: !opt.disabled, isSubagent: !!opt.nested });
  const full = (/** @type {string} */ p) => path.resolve(root, p);
  const pool = new SubagentPool(), pathLock = new PathLock();
  const reload = () => {
    const fresh = new ChatStore(root);
    fresh.batchAlive = () => false;
    return fresh.read(chat.id);
  };
  const tools = {
    roots: () => [root],
    singleFile: () => true,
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
  const batch = () => answer(opt.noContract ? "" : opt.contract || contract,
    (opt.jobs || assignments).map((/** @type {any} */ a) => call("delegate", a, a.role)));
  const engine = new Engine({
    settings, onEvent: e => events.push(e),
    client: { async reply(/** @type {any} */ request) {
      if (!request.tools) {
        if (opt.cooldown) {
          const gateway = new GatewayClient({ endpoint: "https://example.invalid", apiKey: "" });
          gateway._waitCooldown = async () => {
            cooldowns++;
            if (opt.cooldown === "policy") readOnly = true;
            if (opt.cooldown === "model") allowed = false;
            if (opt.cooldown === "steer") engine.steer("Change units.");
          };
          gateway._streamOnce = async () => { reviews.push(request); throw new Error("unexpected send"); };
          return gateway.reply(request);
        }
        reviews.push(request);
        pending = reload();
        if (opt.error) throw Object.assign(new Error("uncertain"), { uncertain: true, usage: answer("").usage });
        if (opt.stopReview) engine.stop();
        if (opt.stopThrow) { engine.stop(); throw new Error("cancelled"); }
        if (opt.echo) return answer("FINDINGS original in.js");
        if (opt.verdict) return answer(opt.verdict);
        if (opt.inject) return answer("CLEAR", [write("other"), call("delegate", assignments[0], "nested")]);
        if (opt.cut) return { ...answer("CLEAR"), finishReason: "length" };
        return { ...answer(request.messages.at(-1).content.includes(saved["out.js"]) &&
          request.messages.at(-1).content.includes(saved["in.js"]) ? mismatch : "INCOMPLETE Need both sides."),
          usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } };
      }
      parents.push(request);
      if (opt.switch) switched = true;
      if (parents.length === 1 && (opt.small || opt.direct)) return answer("", (opt.small ? ["out.js"] : Object.keys(saved)).map(write));
      if (parents.length === 1 || (parents.length === 2 && opt.repeat) || opt.alwaysDelegate) return batch();
      if (parents.length === 2 && opt.repair) return answer("", assignments[1].paths.map(write));
      return answer("Finished");
    } },
    host: {
      imageUrl: image => "visual" in image ? null : "data:image/png;base64,AAAA",
      ...base, save: async c => {
        if (c.messages.some(m => m.content?.includes(COORDINATION.pending) || m.meta?.summary?.includes("check outstanding"))) savedPending = true;
        return store.save(c);
      },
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
          args, exactScope: ctx.exactScope, baseTools: tools, parentChat: chat, parentSignal: ctx.signal, pathLock, pool, onChange: ctx.onChange,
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
    await engine.ask(chat, opt.small ? "Fix one typo." : task, { coordinate: opt.coordinate, readOnlyTurn: opt.plan, context: opt.context,
      coordinationContext: opt.coordinationContext,
      typed: opt.forged ? "/coordinate --review " + task : task });
    if (opt.resume) await engine.resume(chat);
    const again = parents.length ? reload() : chat;
    return { parents, children, reviews, writes, events, chat: again, pending, savedPending, cooldowns,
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

test("parent keeps personal history while editors and tool-free review see only the selected passage", async () => {
  const s = await scenario({ coordinate: "review", history: true, context: "unrelated undo\n\nselected passage", coordinationContext: "selected passage" });
  const parent = JSON.stringify(s.parents[0].messages);
  for (const text of ["unrelated undo", "previous personal finding", "expired inspection", "image_url"]) assert.ok(parent.includes(text), text);
  assert.equal(s.children.length, 4);
  assert.equal(s.reviews.length, 1);
  assert.equal(s.reviews[0].tools, undefined);
  for (const request of [...s.children, ...s.reviews]) {
    const body = JSON.stringify(request.messages);
    assert.match(body, /selected passage/);
    assert.doesNotMatch(body, /unrelated undo|previous personal finding|expired inspection|card #1|image_url|data:image/);
  }
  assert.equal(s.chat.messages[2].meta.personalNote, true);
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

test("automatic Undo notices reach only the parent and take no space from the shared request", async () => {
  const notices = Array.from({ length: 65 }, (_, i) => CONTEXT.undid(
    "fixtures/synthetic/component-" + i + "/calculation/producer" + i + ".js", "Edited a placeholder variable")).join("\n\n");
  assert.ok(notices.length > 6000);
  const selected = "selected " + "x".repeat(6000 - JSON.stringify({ request: task, context: "selected " }).length);
  for (const shared of ["", selected]) {
    const context = shared ? notices + "\n\n" + shared : notices;
    const s = await scenario({ coordinate: "review", context, coordinationContext: shared });
    assert.ok(s.parents[0].messages.some(m => m.content?.endsWith(context)));
    assert.equal(s.children.length, 4);
    assert.equal(s.reviews.length, 1);
    for (const request of [...s.children, ...s.reviews]) {
      const body = JSON.stringify(request.messages);
      assert.doesNotMatch(body, /placeholder variable|synthetic\/component-/);
      if (shared) assert.ok(body.includes(shared));
    }
  }
  // The explicit shared field is authoritative even for a caller with a short parent context.
  const over = await scenario({ coordinate: "review", context: "short", coordinationContext: selected + "!" });
  assert.equal(over.parents.length + over.children.length + over.reviews.length, 0);
  assert.match(over.events.find(e => e.type === "error").message, /6,000/);
});

test("the complete shared plan still has a 10,000 encoded character cap", () => {
  const grant = { task, context: "x".repeat(5000), model: "model-a", review: true };
  const parsed = assignments.map(args => ({ args }));
  const resolve = (/** @type {string[]} */ paths) => ({ logical: paths.map(normalizeLockPath), normalized: paths.map(normalizeLockPath) });
  const group = prepare(grant, contract, parsed, 55000, resolve);
  assert.ok(group);
  const exact = contract + "a".repeat(10000 - group.plan.length);
  assert.equal(prepare(grant, exact, parsed, 55000, resolve)?.plan.length, 10000);
  assert.equal(prepare(grant, exact + "a", parsed, 55000, resolve), null);
});

test("large selections and escaped attachments refuse before any request, a short context reaches each worker", async () => {
  for (const context of ["a".repeat(9800), "\n".repeat(4000)]) {
    const s = await scenario({ coordinate: "review", context });
    assert.equal(s.parents.length + s.children.length + s.reviews.length, 0);
    assert.match(s.events.find(e => e.type === "error").message, /shorten the selection or remove attachments/i);
  }
  const context = "reference " + "x".repeat(5000);
  const s = await scenario({ coordinate: "review", context });
  assert.equal(s.reviews.length, 1);
  assert.ok(s.children.every(r => r.messages[1].content.includes(context)));
});

test("invalid contract, missing check and scout proposals are consumed once and repeated refusals end the loop", async () => {
  for (const opt of [{ contract: "ok" }, { contract: "Contract: return cents as an integer." },
    { contract: "Contract:   \nCheck: the API must return integer cents." },
    { contract: "Contract: the API must return integer cents.\nCheck:  " },
    { jobs: [{ ...assignments[0], resume: "w0123456789" }, assignments[1]] },
    { jobs: [{ ...assignments[0], mode: "read" }, assignments[1]] }]) {
    const s = await scenario({ ...opt, coordinate: "review", repeat: true });
    assert.equal(s.parents.length, 2);
    assert.equal(s.children.length + s.reviews.length, 0);
    assert.match(s.parents[0].messages.at(-1).content, /No scouts/);
    assert.match(s.results[0].content, /Contract: and Check:/);
    assert.match(s.events.find(e => e.type === "error").message, /Two delegate batches could not run/);
  }
});

test("must stays in the contract and two extra batches after success stop without a second group", async () => {
  const terms = "Contract: the API must return integer cents";
  for (const proposal of [terms, terms + "\nCheck: examples round trip.", terms + "\r\nChecks: amounts must match."]) {
    const s = await scenario({ coordinate: "review", contract: proposal, alwaysDelegate: true });
    assert.deepEqual([s.parents.length, s.children.length, s.reviews.length, s.writes.length], [3, 4, 1, 4]);
    assert.ok(s.reviews[0].messages[1].content.includes(JSON.stringify(proposal)));
    assert.match(s.events.find(e => e.type === "error").message, /Two delegate batches could not run/);
    assert.match(s.chat.messages[2].meta.chips[0], /review findings/);
  }
});

test("a clear mismatch stays visible to the parent and in saved history without a clean chip", async () => {
  const verdict = "Clear mismatch: out.js:1 returns cents but in.js:1 reads totalCents.";
  const s = await scenario({ coordinate: "review", verdict });
  assert.equal(s.reviews.length, 1);
  assert.ok(s.results.at(-1).content.includes(verdict));
  assert.ok(s.parents[1].messages.at(-1).content.includes(verdict));
  assert.match(s.results.at(-1).meta.summary, /review incomplete/);
  assert.match(s.chat.messages[2].meta.chips[0], /review incomplete/);
});

test("chips reflect actual grant and outcome, plan-only saves never promise a review", async () => {
  for (const opt of [{ readOnly: true }, { disabled: true }, { nested: true }, { switch: true }, { small: true }]) {
    const s = await scenario({ ...opt, coordinate: "review" });
    assert.equal(s.children.length + s.reviews.length, 0);
    assert.match(s.chat.messages[2].meta.chips[0], /^Direct/);
  }
  const plan = await scenario({ coordinate: "plan" });
  assert.equal(plan.savedPending, false);
  assert.match(plan.chat.messages[2].meta.chips[0], /plan only/);
  assert.match(plan.results.at(-1).content, /No extra review requested/);
  const echoed = await scenario({ coordinate: "review", echo: true });
  assert.equal(echoed.savedPending, true);
  assert.match(echoed.chat.messages[2].meta.chips[0], /review findings/);
  assert.match(echoed.results.at(-1).content, /original in.js/); // reviewer prose is saved
  assert.doesNotMatch(JSON.stringify(echoed.chat), /original out.js/); // transient snapshot is not
});

test("review admission is checked after cooldown, and Stop while waiting for a response stays visible", async () => {
  for (const cooldown of ["policy", "model", "steer"]) {
    const denied = await scenario({ coordinate: "review", cooldown });
    assert.equal(denied.cooldowns, 1);
    assert.equal(denied.reviews.length, 0);
    assert.match(denied.results.at(-1).meta.summary, /review incomplete/);
  }
  for (const opt of [{ stopThrow: true }, { stopReview: true }]) {
    const s = await scenario({ ...opt, coordinate: "review" });
    assert.equal(s.reviews.length, 1);
    assert.match(s.results.at(-1).content, /Review stopped/);
    assert.match(s.chat.messages[2].meta.chips[0], /stopped/);
    assert.equal(s.chat.usage.subagentTokens, 4 * 110 + (opt.stopReview ? 520 : 0));
  }
});

function planGroup() {
  const group = prepare({ task, context: "", model: "model-a", review: true }, contract, assignments.map(args => ({ args })),
    55000, paths => ({ logical: paths.map(normalizeLockPath), normalized: paths.map(normalizeLockPath) }));
  assert.ok(group);
  return group;
}
const event = (/** @type {string} */ file) => ({ path: file, targets: [file] });
const worker = (/** @type {any[]} */ changes) => ({ meta: { changes } });

test("moves invalidate both names including uncertain moves, without consuming a review", async () => {
  for (const uncertain of [true, false]) {
    const group = planGroup(), a = event("out.js"), b = event("out.txt");
    const move = { ...b, from: a.path, moved: true, uncertain };
    const changes = [a, b, move];
    for (const c of changes) group.record(c, c === move ? undefined : { before: "before", after: "stale" });
    const ev = group.evidence([worker(changes), worker([])]);
    assert.deepEqual(ev.samples, []);
    assert.match(ev.summary, /no recorded edit: "out.js", "out.txt"/);
    assert.equal(changes.length, 3);
    let sent = 0;
    await review(group, ev, new AbortController().signal, async () => "", async () => sent++);
    assert.equal(sent, 0);
  }
});

test("continuous saves span first before to final after, with uncertain saved text marked explicitly", () => {
  for (const uncertain of [false, true]) {
    const group = planGroup();
    const messages = assignments.map(({ paths }) => worker(paths.flatMap(p => {
      const changes = Array.from({ length: 8 }, (_, i) => ({ ...event(p), uncertain: uncertain && i === 3, after: "hash" }));
      changes.forEach((c, i) => group.record(c, { before: p + i, after: p + (i + 1) }));
      return changes;
    })));
    const ev = group.evidence(messages);
    assert.equal(ev.samples.length, 4);
    assert.equal(ev.incomplete, uncertain);
    if (uncertain) assert.match(ev.summary, /formatting or concurrent save/);
    for (const sample of ev.samples) {
      assert.equal(sample.before, sample.path + "0");
      assert.equal(sample.after, sample.path + "8");
      assert.equal(!!sample.uncertain, uncertain);
    }
  }
});

test("widely separated edits include the top and bottom and never hide clipping", () => {
  const group = planGroup(), change = event("out.js");
  const body = "\nline".repeat(1000);
  group.record(change, { before: "a" + body + "b", after: "first" + body + "last" });
  const ev = group.evidence([worker([change]), worker([])]);
  assert.match(ev.samples[0].after, /^first/);
  assert.match(ev.samples[0].afterTail, /last$/);
  assert.equal(ev.samples[0].afterEndLine, 1001);
  assert.match(ev.summary, /clipped/);
});

test("gateway completion variants and formatted verdicts are accepted, blocked and truncated answers never are", async () => {
  const group = planGroup();
  const check = (/** @type {string} */ finishReason, /** @type {string} */ content, incomplete = false) =>
    review(group, { summary: "", samples: [{}], incomplete }, new AbortController().signal, async () => "",
      async () => ({ ...answer(content), finishReason }));
  for (const reason of ["stop", "eos", "end_turn", ""]) {
    for (const verdict of ["## FINDINGS", "Verdict: FINDINGS", "> **FINDINGS**"]) {
      assert.equal((await check(reason, verdict)).status, "review findings");
    }
    for (const verdict of ["CLEAR", "CLEAR.", "Verdict: CLEAR", "**Verdict:** CLEAR", "## **CLEAR**"]) {
      assert.equal((await check(reason, verdict)).status, "review returned", verdict);
    }
    for (const verdict of ["clear", "Clear", "Clear mismatch: wrong units", "CLEAR mismatch", "CLEAR but INCOMPLETE",
      "CLEAR\nFINDINGS: mismatched fields", "Verdict: CLEAR.\r\nINCOMPLETE", "**CLEAR**: missing test",
      "CLEAR\nThe consumer reads the wrong field.", "INCOMPLETE: missing evidence", "I think it is CLEAR"]) {
      const r = await check(reason, verdict);
      assert.equal(r.status, "review incomplete", verdict);
      assert.ok(r.body.includes(verdict));
    }
  }
  assert.equal((await check("stop", "CLEAR", true)).status, "review incomplete");
  const long = await check("stop", "CLEAR\n" + "x".repeat(4100) + "INCOMPLETE");
  assert.equal(long.status, "review incomplete");
  assert.match(long.body, /Answer clipped/);
  for (const reason of ["length", "content_filter", "tool_calls", "function_call", "truncated", "max_tokens"]) {
    const r = await check(reason, "CLEAR");
    assert.equal(r.status, "review incomplete");
    assert.doesNotMatch(r.body, /CLEAR/);
  }
});

test("Empty optional resume fields leave coordinated editors fresh", async () => {
  const s = await scenario({ coordinate: "review", jobs: [{ ...assignments[0], resume: "" }, { ...assignments[1], resume: null }] });
  assert.ok(s.children.length >= 2);
  assert.equal(s.reviews.length, 1);
});
