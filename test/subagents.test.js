// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Engine } = require("../src/engine.js");
const { parseReply } = require("../src/assist.js");
const { SUBAGENT, TEXTS, systemPrompt, toolDefinitions } = require("../src/prompt.js");
const { PathLock } = require("../src/runs.js");
const {
  Semaphore,
  SubagentPool,
  isWithinScope,
  scopesOverlap,
  resolveSubagentScope,
  createSubagentTools,
  runSubagent,
  MAX_REPORT_CHARS,
} = require("../src/subagents.js");

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

const ROOT = path.resolve("subagent-ws");
const SCRATCH = path.resolve("subagent-scratch", "parent1");

/** Minimal fake WorkspaceTools matching the subset consumed by `src/subagents.js`. */
function makeFakeTools(handlers = {}) {
  return {
    resolve(raw) {
      const text = String(raw || "").trim();
      if (!text) throw new Error("empty");
      if (text === "solder:help") return { full: "solder:help", inside: false, builtin: true, shown: "solder:help" };
      const full = path.isAbsolute(text) ? path.resolve(text) : path.resolve(ROOT, text);
      const inside = isWithinScope(full, [ROOT.toLowerCase()]);
      const inScratch = isWithinScope(full, [SCRATCH.toLowerCase()]);
      const shown = inside ? path.relative(ROOT, full).split(path.sep).join("/") : full;
      return { full, inside, inScratch, builtin: false, shown };
    },
    inScratch(full) { return isWithinScope(full, [SCRATCH.toLowerCase()]); },
    needsApproval(name, args) {
      if (handlers.needsApproval) return handlers.needsApproval(name, args);
      const check = (p) => {
        if (!p) return null;
        const r = this.resolve(p);
        if (/(^|[\\/])\.(git|vscode)([\\/]|$)/i.test(r.full) || /AGENTS\.md$/i.test(r.full)) return "Touches a protected file.";
        if (!r.inside && !r.inScratch) return "Outside the workspace.";
        return null;
      };
      if (name === "move_item") return check(args?.from) || check(args?.to);
      return check(args?.path);
    },
    lockPaths(name, args) {
      if (name === "move_item") return [args?.from, args?.to].filter(Boolean).map((p) => this.resolve(p).full);
      if (name === "edit_file" || name === "write_file" || name === "remove_item") return args?.path ? [this.resolve(args.path).full] : [];
      return [];
    },
    shown(full) { return path.relative(ROOT, full).split(path.sep).join("/"); },
    settleEdits() { return []; },
    async run(name, args, ctx) {
      if (handlers.run) return await handlers.run(name, args, ctx);
      return { output: `ran ${name}`, summary: `${name} ok`, failed: false };
    },
  };
}

test("Semaphore enforces FIFO concurrency cap and cleanly rejects aborted waiters", async () => {
  const sem = new Semaphore(2);
  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  assert.equal(sem.active, 2);

  const ac = new AbortController();
  const order = [];
  const p3 = sem.acquire(ac.signal).then((r) => { order.push("3"); return r; });
  const p4 = sem.acquire().then((r) => { order.push("4"); return r; });
  ac.abort();
  await assert.rejects(p3, { name: "AbortError" });
  r1();
  const r4 = await p4;
  assert.deepEqual(order, ["4"]);
  assert.equal(sem.active, 2);
  r2(); r4();
  assert.equal(sem.active, 0);
});

test("isWithinScope matches self and descendants only (never ancestors or sibling prefixes)", () => {
  const scope = [path.join(ROOT, "src", "auth")].map((p) => process.platform === "win32" ? p.toLowerCase() : p);
  assert.equal(isWithinScope(path.join(ROOT, "src", "auth"), scope), true);
  assert.equal(isWithinScope(path.join(ROOT, "src", "auth", "login.js"), scope), true);
  assert.equal(isWithinScope(path.join(ROOT, "src", "auth-extra", "login.js"), scope), false);
  assert.equal(isWithinScope(path.join(ROOT, "src"), scope), false);
  assert.equal(scopesOverlap(["src/a.js"], ["src/b.js"]), false);
  assert.equal(scopesOverlap(["src"], ["src/b.js"]), true);
});

test("resolveSubagentScope rejects empty, builtin, external and protected paths while accepting workspace and scratch", () => {
  const tools = makeFakeTools();
  assert.equal(resolveSubagentScope([], tools).ok, false);
  assert.equal(resolveSubagentScope(["solder:help"], tools).ok, false);
  assert.equal(resolveSubagentScope([path.resolve("elsewhere", "x.js")], tools).ok, false);
  assert.equal(resolveSubagentScope([".git/config"], tools).ok, false);
  assert.equal(resolveSubagentScope(["AGENTS.md"], tools).ok, false);

  const ok = resolveSubagentScope(["src/a.js", "src/a.js", path.join(SCRATCH, "draft.js")], tools);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.normalized.length, 2);
});

test("createSubagentTools blocks nesting, read-mode writes, deletions, out-of-scope edits, and approval-gated calls", async () => {
  const touched = [];
  const changes = [];
  const base = makeFakeTools({
    async run(name, args) {
      touched.push(name);
      if (name === "edit_file" || name === "move_item") {
        const target = base.resolve(args.to || args.path);
        return { output: "ok", summary: `Edited ${target.shown}`, failed: false, change: { path: target.full, shown: target.shown } };
      }
      return { output: "read ok", summary: "Read", failed: false };
    },
  });

  const reader = createSubagentTools(base, { mode: "read", assist: true });
  assert.equal(reader.needsApproval(), null);
  assert.equal((await reader.run("delegate", { role: "x", task: "y" }, {})).output, SUBAGENT.noRecursion);
  assert.equal((await reader.run("edit_file", { path: "src/a.js" }, {})).failed, true);
  const extRead = await reader.run("read_file", { path: path.resolve("outside", "secret.txt") }, {});
  assert.equal(extRead.failed, true);
  assert.match(extRead.output, /requires direct approval/);
  assert.equal((await reader.run("read_file", { path: "src/a.js" }, {})).failed, false);

  const scope = resolveSubagentScope(["src/owned"], base);
  assert.equal(scope.ok, true);
  const editor = createSubagentTools(base, {
    mode: "edit",
    normalizedScope: scope.ok ? scope.normalized : [],
    shownScope: scope.ok ? scope.shown : [],
    pathLock: new PathLock(),
    changes,
  });
  assert.equal((await editor.run("remove_item", { path: "src/owned/a.js" }, {})).output, SUBAGENT.noRemove);
  assert.match((await editor.run("edit_file", { path: "src/other.js" }, {})).output, /outside this subagent's assigned write scope/);
  assert.match((await editor.run("move_item", { from: "src/other.js", to: "src/owned/x.js" }, {})).output, /outside this subagent's assigned write scope/);
  assert.equal((await editor.run("move_item", { from: "src/other.js", to: "src/owned/x.js", copy: true }, {})).failed, false);
  assert.equal((await editor.run("edit_file", { path: "src/owned/a.js" }, {})).failed, false);
  assert.equal((await editor.run("read_file", { path: "src/other.js" }, {})).failed, false, "edit subagents may read outside their write scope");
  assert.equal(changes.length, 2);
});

test("runSubagent defaults read mode to Assist lane, falls back without an Assist target, keeps edit on Tool lane, queues cleanly, and preserves parent context gauge", async () => {
  const seen = [];
  const pool = new SubagentPool({ assistLimit: 2, toolLimit: 2 });
  const parent = Engine.newChat();
  parent.usage = { tokens: 1000, assistTokens: 50, context: 42_000, prompt: 42_000, cached: 38_000 };
  const baseTools = makeFakeTools({
    async run(name, args, ctx) {
      assert.equal(ctx.chat.backupChatId, parent.id, "subagent backups must live under the parent chat id");
      const r = baseTools.resolve(args.path);
      return { output: "edited", summary: `Edited ${r.shown}`, failed: false, change: { path: r.full, shown: r.shown } };
    },
  });

  // Read scout defaults to Assist when assistModel is present.
  let assistPrompt = "";
  const readRes = await runSubagent({
    args: { role: "Auth audit", task: "Check auth folder." },
    parentChat: parent,
    baseTools,
    pool,
    assistModel: "assist-a",
    toolModel: "model-a",
    newChat: () => Engine.newChat(),
    createEngine: ({ childChat, lane, onEvent }) => ({
      stop() {},
      async ask(chat, prompt) {
        seen.push({ lane, model: childChat.model });
        assistPrompt = prompt;
        onEvent({ type: "running", label: "read_file src/auth.js" });
        chat.usage.assistTokens = 320;
        chat.messages.push({ role: "assistant", content: "Found nothing risky in src/auth.js:12." });
      },
    }),
  });
  assert.equal(readRes.failed, false);
  assert.deepEqual(seen[0], { lane: "assist", model: "assist-a" });
  assert.match(assistPrompt, /focused read-only subtask/i);
  assert.match(readRes.output, /\[Subagent: Auth audit · read · assist · 1 call\]/);
  assert.equal(parent.usage.assistTokens, 370);
  assert.equal(parent.usage.context, 42_000, "parent context window gauge must stay untouched");

  // Falls back to Tool model when no assistModel is configured, and clamps huge output.
  const deepRes = await runSubagent({
    args: { role: "Deep trace", task: "Trace race." },
    parentChat: parent,
    baseTools,
    pool,
    assistModel: "",
    toolModel: "model-a",
    newChat: () => Engine.newChat(),
    createEngine: ({ childChat, lane }) => ({
      stop() {},
      async ask(chat) {
        seen.push({ lane, model: childChat.model });
        chat.usage.tokens = 500;
        chat.messages.push({ role: "assistant", content: "X".repeat(MAX_REPORT_CHARS + 2000) });
      },
    }),
  });
  assert.deepEqual(seen[1], { lane: "tool", model: "model-a" });
  assert.match(deepRes.output, /characters omitted/);
  assert.equal(parent.usage.tokens, 1500);

  // Edit mode always stays on Tool lane, refuses read-only / plan turns, and returns rolled-up changes.
  const blockedRo = await runSubagent({
    args: { role: "Fix", task: "Edit a", mode: "edit", paths: ["src/a.js"] },
    parentChat: parent, baseTools, pool, readOnly: true, assistModel: "assist-a", toolModel: "model-a",
    newChat: () => Engine.newChat(), createEngine: () => { throw new Error("should not run"); },
  });
  assert.equal(blockedRo.output, TEXTS.readOnly);
  const blockedTurn = await runSubagent({
    args: { role: "Fix", task: "Edit a", mode: "edit", paths: ["src/a.js"] },
    parentChat: parent, baseTools, pool, turnReadOnly: true, assistModel: "assist-a", toolModel: "model-a",
    newChat: () => Engine.newChat(), createEngine: () => { throw new Error("should not run"); },
  });
  assert.equal(blockedTurn.output, TEXTS.readOnlyTurn);

  const previewed = [];
  const editRes = await runSubagent({
    args: { role: "Update a", task: "Edit src/a.js", mode: "edit", paths: ["src/a.js"] },
    parentChat: parent,
    baseTools,
    pathLock: new PathLock(),
    pool,
    assistModel: "assist-a",
    toolModel: "model-a",
    newChat: () => Engine.newChat(),
    onFileChanged: (full) => previewed.push(full),
    createEngine: ({ childChat, lane, subTools, onEvent }) => ({
      stop() {},
      async ask(chat) {
        seen.push({ lane, model: childChat.model });
        onEvent({ type: "running", label: "edit_file src/a.js" });
        await subTools.run("edit_file", { path: "src/a.js", old_text: "a", new_text: "b" }, { chat });
        chat.messages.push({ role: "assistant", content: "Updated src/a.js." });
      },
    }),
  });
  assert.equal(editRes.failed, false);
  assert.deepEqual(seen[2], { lane: "tool", model: "model-a" });
  assert.equal(editRes.changes?.length, 1);
  assert.equal(previewed.length, 1);

  // Assist semaphore queues excess parallel scouts cleanly (limit = 2).
  let active = 0;
  let maxActive = 0;
  const many = await Promise.all([1, 2, 3, 4, 5].map((n) => runSubagent({
    args: { role: `Scout ${n}`, task: "Look." },
    parentChat: parent, baseTools, pool, assistModel: "assist-a", toolModel: "model-a",
    newChat: () => Engine.newChat(),
    createEngine: () => ({
      stop() {},
      async ask(chat) {
        active++; maxActive = Math.max(maxActive, active);
        await tick(20);
        active--;
        chat.messages.push({ role: "assistant", content: `done ${n}` });
      },
    }),
  })));
  assert.equal(maxActive, 2);
  assert.equal(many.every((r) => !r.failed), true);

  // Aborting an edit subagent mid-run still hands back changes already written before Stop.
  const ac = new AbortController();
  const stoppedEdit = await runSubagent({
    args: { role: "Partial", task: "Edit then wait", mode: "edit", paths: ["src/a.js"] },
    parentChat: parent, parentSignal: ac.signal, baseTools, pool, toolModel: "model-a",
    newChat: () => Engine.newChat(),
    createEngine: ({ subTools }) => {
      let release;
      return {
        stop() { release?.(); },
        async ask(chat) {
          await subTools.run("edit_file", { path: "src/a.js", old_text: "a", new_text: "b" }, { chat });
          setTimeout(() => ac.abort(), 10);
          await new Promise((r) => { release = r; });
        },
      };
    },
  });
  assert.equal(stoppedEdit.failed, true);
  assert.equal(stoppedEdit.changes?.length, 1);
});

test("Engine parallelizes disjoint edit subagents, serializes overlapping ones, blocks recursion, and saves meta.changes", async () => {
  let inflight = 0;
  let maxDisjoint = 0;
  let maxOverlap = 0;
  let retargeted = false;
  let saves = 0;
  let phase = "disjoint";
  const toolCalls = (list) => ({
    content: "",
    calls: list.map((args, i) => ({ id: `${phase}_${i}`, name: "delegate", arguments: JSON.stringify(args) })),
    finishReason: "tool_calls",
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  });
  let turn = 0;
  const engine = new Engine({
    client: {
      async reply() {
        turn++;
        if (turn === 1) {
          phase = "disjoint";
          return toolCalls([
            { role: "A", task: "Edit a", mode: "edit", paths: ["src/a.js"] },
            { role: "B", task: "Edit b", mode: "edit", paths: ["src/b.js"] },
          ]);
        }
        if (turn === 2) {
          phase = "overlap";
          return toolCalls([
            { role: "C", task: "Edit a1", mode: " EDIT ", paths: [path.join(ROOT, "src/a.js")] },
            { role: "D", task: "Edit a2", mode: "edit", paths: ["src"] },
          ]);
        }
        return { content: "All set.", calls: [], finishReason: "stop", usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 } };
      },
    },
    host: {
      systemPrompt: async () => systemPrompt({ workspace: ROOT }),
      needsApproval: () => null,
      resolveScope: (paths) => paths.map((p) => {
        // The scopes are independent at admission. A folder retargets by the
        // time the scheduler checks again. Preserve the serialization guard.
        if (phase === "overlap" && p === "src" && !retargeted) {
          retargeted = true;
          return path.resolve(ROOT, "elsewhere");
        }
        return path.resolve(ROOT, p);
      }),
      save: async () => { saves++; },
      async runTool(_name, args) {
        inflight++;
        if (phase === "disjoint") maxDisjoint = Math.max(maxDisjoint, inflight);
        else maxOverlap = Math.max(maxOverlap, inflight);
        await tick(30);
        inflight--;
        return { output: `done ${args.role}`, summary: `Subagent: ${args.role}`, failed: false, changes: [{ path: path.join(ROOT, args.paths[0]), shown: args.paths[0] }] };
      },
    },
    settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 10, readOnly: false }),
    onEvent: () => {},
  });
  const chat = Engine.newChat();
  await engine.ask(chat, "Update both modules.");
  assert.equal(maxDisjoint, 2, "disjoint edit subagents should run concurrently");
  assert.equal(retargeted, true);
  assert.equal(maxOverlap, 1, "overlapping edit subagents must run sequentially");
  assert.ok(saves >= 4, "each delegated edit result carrying meta.changes must trigger an immediate save");
  const toolMsgs = chat.messages.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 4);
  assert.equal(toolMsgs[0].meta.changes.length, 1);

  // Child subagent engine omits `delegate` from offered tools and refuses direct recursion.
  let offeredNames = [];
  let childTurn = 0;
  const childEngine = new Engine({
    client: {
      async reply(req) {
        offeredNames = (req.tools || []).map((t) => t.function.name);
        childTurn++;
        if (childTurn === 1) return toolCalls([{ role: "Nested", task: "Loop" }]);
        return { content: "Done directly.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } };
      },
    },
    host: {
      systemPrompt: async () => systemPrompt({ workspace: ROOT, allowDelegate: false }),
      needsApproval: () => null,
      save: async () => {},
      runTool: async () => { throw new Error("nested delegate must never hit host.runTool"); },
    },
    settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 5, allowDelegate: false, isSubagent: true }),
    onEvent: () => {},
  });
  const childChat = Engine.newChat();
  await childEngine.ask(childChat, "Check files.");
  assert.equal(offeredNames.includes("delegate"), false);
  const refused = childChat.messages.find((m) => m.role === "tool");
  assert.equal(refused?.content, SUBAGENT.noRecursion);

  // Assist parser rejects `delegate` blocks cleanly.
  const assistParsed = parseReply('```tool\n{"tool":"delegate","role":"A","task":"B"}\n```');
  assert.equal(assistParsed.calls.length, 0);
  assert.equal(assistParsed.unknown, "delegate");
  assert.equal(toolDefinitions(true, true, true, true).find((t) => t.function.name === "delegate")?.function.parameters.properties.mode, undefined);
  assert.equal(toolDefinitions(false, true, true, false).some((t) => t.function.name === "delegate"), false);
});

test("Stop, policy changes and save errors drain launched delegates and recover each edit once in request order", async () => {
  const fs = require("node:fs");
  const { ChatStore } = require("../src/store.js");
  for (const fault of ["stop", "policy", "save"]) {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "drain-"));
    try {
      const store = new ChatStore(dir);
      const chat = Engine.newChat();
      chat.titleSource = "user";
      const gates = [Promise.withResolvers(), Promise.withResolvers()];
      const committed = Promise.withResolvers();
      const firstStored = Promise.withResolvers();
      let readOnly = false, threw = false, issued = false;
      const engine = new Engine({
        settings: () => ({ model: "model-a", compactAt: 100000, maxRounds: 4, readOnly }),
        onEvent() {},
        client: { async reply() {
          if (issued) return { content: "Done", calls: [], finishReason: "stop" };
          issued = true;
          return { content: "", calls: ["a", "b"].map((p) => ({ id: p, name: "delegate",
            arguments: JSON.stringify({ role: p, task: "Change " + p, paths: [p], mode: " EDIT " }) })) };
        } },
        host: {
          systemPrompt: async () => "test", needsApproval: () => null,
          async save(c) {
            if (c.messages.at(-1)?.tool_call_id === "a") {
              firstStored.resolve();
              if (fault === "save" && !threw) { threw = true; throw new Error("disk busy"); }
            }
            await store.save(c);
          },
          async runTool(name, args, ctx) {
            const change = { path: args.role };
            await ctx.onChange(change);
            if (args.role === "b") committed.resolve();
            await gates[args.role === "a" ? 0 : 1].promise;
            return { output: "saved", summary: "saved", changes: [change] };
          },
        },
      });
      const asking = engine.ask(chat, "Go");
      await committed.promise;
      const reload = () => {
        const fresh = new ChatStore(dir);
        fresh.batchAlive = () => false; // simulate the original extension host having exited
        return fresh.read(chat.id).messages.filter((m) => m.role === "tool");
      };
      assert.equal(reload()[1].meta.changes[0].path, "b");
      if (fault === "stop") engine.stop();
      if (fault === "policy") readOnly = true;
      gates[0].resolve();
      await firstStored.promise;
      assert.equal(engine.busy, true);
      gates[1].resolve();
      await asking;
      assert.equal(threw, fault === "save");
      assert.deepEqual(reload().map((m) => [m.tool_call_id, m.meta.changes.map((c) => c.path)]), [["a", ["a"]], ["b", ["b"]]]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a queued edit checks cancellation, approval and scope after acquiring the lock", async () => {
  for (const cause of ["cancel", "dirty", "link"]) {
    const ac = new AbortController();
    let changed = false;
    const tools = makeFakeTools({
      needsApproval: () => changed && cause === "dirty" ? "dirty" : null,
      run() { assert.fail("must not start"); },
    });
    tools.canonical = (full) => changed && cause === "link" ? path.join(ROOT, "other") : full;
    const sub = createSubagentTools(tools, {
      mode: "edit", normalizedScope: resolveSubagentScope(["src"], tools).normalized,
      pathLock: { async withPaths(paths, fn) {
        changed = true;
        if (cause === "cancel") ac.abort();
        return fn();
      } },
    });
    assert.equal((await sub.run("write_file", { path: "src/x" }, { signal: ac.signal })).failed, true);
  }
});

/** Script a real child loop, including the round limit and its terminal events. */
async function scriptedChild(reply, extra = {}) {
  const parent = Engine.newChat();
  return runSubagent({
    args: { role: "Audit", task: "Review", mode: "edit", paths: ["src"] },
    parentChat: parent, toolModel: "model-a", pool: new SubagentPool(),
    baseTools: makeFakeTools({ run: async () => ({ output: "saved", summary: "Saved", change: { path: "src/a" } }) }),
    newChat: () => Engine.newChat(),
    createEngine: ({ onEvent, subTools, maxRounds }) => new Engine({
      client: { reply },
      host: { systemPrompt: async () => "test", save: async () => {}, needsApproval: () => null, runTool: subTools.run },
      settings: () => ({ model: "model-a", isSubagent: true, maxRounds, compactAt: 100000 }), onEvent,
    }),
    ...extra,
  });
}

test("child errors, cutoff, timeout and refused batches never become successful narration, even after an edit", async () => {
  for (const end of ["error", "length", "timeout", "round", "complete"]) {
    let n = 0;
    const result = await scriptedChild(async (req) => {
      if (!n++ || end === "round") return { content: "I will edit both.", calls: [
        { id: "a", name: "write_file", arguments: '{"path":"src/a","content":"ok"}' }] };
      if (end === "timeout") await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        req.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (end === "error") throw new Error("scripted failure");
      return { content: "Final text", calls: [], finishReason: end === "length" ? "length" : "stop" };
    }, { maxEditSteps: 1, timeoutMs: end === "timeout" ? 30 : 10000 });
    assert.equal(result.failed, end !== "complete", result.output);
    assert.equal(result.changes?.length, 1);
    assert.doesNotMatch(result.output, /I will edit/);
    assert.match(result.output, { error: /scripted failure/, length: /output limit/, timeout: /timed out/, round: /round subagent limit/, complete: /Final text/ }[end]);
  }
});

test("observations survive contrary prose, report clipping, a failed request and compaction", async () => {
  let calls = 0;
  const result = await scriptedChild(async () => calls++ === 0 ? { content: "", calls: [
    { id: "a", name: "read_file", arguments: '{"path":"requested"}' },
    { id: "b", name: "search", arguments: '{"query":"x"}' },
    { id: "c", name: "read_file", arguments: '{"path":"AGENTS.md"}' },
  ] } : { content: "Everything checked." + "x".repeat(20000) + "TAIL", calls: [] }, {
    baseTools: makeFakeTools({ run: async (name) => name === "search"
      ? { output: "x".repeat(90000), summary: "200+ hits", observed: { clipped: true, incomplete: true } }
      : { output: "source", summary: "Read", observed: { path: "actual", start: 1, end: 2000, total: 2201, partial: true } } }),
  });
  assert.equal(result.failed, true);
  assert.ok(result.output.length <= MAX_REPORT_CHARS);
  assert.match(result.output, /actual +lines 1–2000 of 2201 \[partial\]/);
  assert.match(result.output, /200\+ hits \[clipped\] \[result truncated\] \[incomplete\]/);
  assert.match(result.output, /failed\/skipped: Needs approval/);
  assert.match(result.output, /unverified[\s\S]*Everything checked[\s\S]*characters omitted[\s\S]*TAIL$/);
  const fn = { name: "delegate", arguments: JSON.stringify({ role: "Audit", mode: "edit", task: "x".repeat(4000), paths: ["src"] }) };
  const messages = [{ role: "assistant", tool_calls: [{ function: fn }] }, { role: "tool", meta: { name: "delegate" }, content: result.output }];
  require("../src/engine.js").pruneCompacted({ messages, compaction: { through: 2 } });
  assert.deepEqual(JSON.parse(messages[0].tool_calls[0].function.arguments), { role: "Audit", mode: "edit", paths: ["src"] });
  assert.equal(messages[1].content, result.output);
});

test("a slot passes directly to the oldest waiter, including abort in the grant microtask and setup errors", async () => {
  const sem = new Semaphore(1);
  const first = await sem.acquire();
  const order = [];
  const queued = sem.acquire().then((release) => { order.push("queued"); return release; });
  first(); first();
  const newcomer = sem.acquire().then((release) => { order.push("new"); return release; });
  const second = await queued;
  assert.deepEqual(order, ["queued"]);
  assert.equal(sem.active, 1);
  second();
  const third = await newcomer;
  const ac = new AbortController();
  const cancelled = sem.acquire(ac.signal);
  const last = sem.acquire();
  third();
  ac.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  (await last)();
  assert.equal(sem.active, 0);

  const pool = new SubagentPool({ toolLimit: 1 });
  await assert.rejects(scriptedChild(() => {}, { pool, createEngine() { throw new Error("setup"); } }), /setup/);
  assert.equal(pool.tool.active, 0);
  const release = await pool.acquire("tool");
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const stopped = await scriptedChild(() => assert.fail("no request"), { pool, timeoutMs: 20 });
    assert.match(stopped.summary, /queue timed out/);
    assert.equal(stopped.failed, true);
  } finally { clearTimeout(keepAlive); release(); }
  assert.equal(pool.tool.active, 0);
});

test("real child engines make no title request, meter repeated prompts, and attribute Tool spend", async () => {
  const parentChat = Engine.newChat();
  parentChat.usage = { tokens: 150, requests: 1, prompt: 100, output: 50, context: 150 };
  let requests = 0;
  const result = await scriptedChild(async () => {
    requests++;
    return { calls: [], content: "Done", usage: { prompt_tokens: 150, completion_tokens: 20 } };
  }, { parentChat });
  await tick(0);
  assert.equal(requests, 1);
  assert.equal(result.workerTokens, 170);
  assert.equal(parentChat.usage.context, 150);
  assert.equal(parentChat.usage.tokens, 320);
  const diagnostic = require("../src/engine.js").tokenReport(parentChat, "test", []).join("\n");
  assert.match(diagnostic, /Delegated Tool requests .*170 tokens/);
  assert.doesNotMatch(diagnostic, /before this was recorded/);

  requests = 0;
  const capped = await scriptedChild(async () => {
    requests++;
    return { calls: [{ id: "r", name: "read_file", arguments: '{"path":"src/a"}' }],
      content: "", usage: { prompt_tokens: 60000, completion_tokens: 20 } };
  }, { parentChat, baseTools: makeFakeTools() });
  assert.equal(requests, 5);
  assert.equal(capped.failed, true);
  assert.match(capped.output, /prompt budget/);
  assert.equal(parentChat.usage.subagentTokens, 170 + 5 * 60020);
});

test("large parallel reports reserve room before launch and started siblings are never replaced by Not run", async () => {
  const chat = Engine.newChat();
  chat.titleSource = "user";
  let sent = false;
  const launched = [];
  const engine = new Engine({
    settings: () => ({ model: "model-a", maxRounds: 10, compactAt: 100000 }),
    host: {
      systemPrompt: async () => "test", needsApproval: () => null, save: async () => {},
      runTool: async (name, args) => {
        launched.push(args.role);
        return { output: args.role.padEnd(MAX_REPORT_CHARS, "x"), summary: args.role, workerTokens: 12 };
      },
    },
    client: { reply: async () => {
      if (sent) return { content: "Done", calls: [] };
      sent = true;
      return { content: "", usage: { prompt_tokens: 50000 }, calls: Array.from({ length: 8 }, (_, i) => ({
        id: "c" + i, name: "delegate", arguments: JSON.stringify({ role: "s" + i, task: "Read " + i }),
      })) };
    } },
    onEvent() {},
  });
  await engine.ask(chat, "Go");
  const tools = chat.messages.filter((m) => m.role === "tool");
  assert.deepEqual(launched, ["s0", "s1", "s2"]);
  assert.equal(tools.length, 8);
  for (let i = 0; i < 8; i++) {
    assert.equal(tools[i].content, i < 3 ? ("s" + i).padEnd(MAX_REPORT_CHARS, "x") : TEXTS.notRunFull);
  }
  assert.equal(engine.answerTokens, 50036);
});

test("Assist scout repair exhaustion stays on Assist and streamed Tool errors never promote partial text", async () => {
  const { ASSIST } = require("../src/prompt.js");
  const parentChat = Engine.newChat();
  const models = [];
  const request = String.fromCharCode(96).repeat(3);
  const failed = await scriptedChild(() => {}, {
    args: { role: "Read", task: "Read src" }, parentChat, assistModel: "assist-a",
    createEngine: ({ onEvent, subTools }) => new Engine({
      client: { async reply(req) {
        models.push(req.model);
        return { content: "Starting.\n" + request + 'tool\n{"tool":"unknown"}\n' + request, calls: [] };
      } },
      host: { save: async () => {}, needsApproval: () => null, runTool: subTools.run,
        assistContext: async () => ({ workspace: ROOT, readOnly: true }) },
      settings: () => ({ model: "model-a", assistModels: ["assist-a"], isSubagent: true, readOnly: true, maxRounds: 12, compactAt: 100000 }),
      onEvent,
    }),
  });
  assert.deepEqual(models, ["assist-a", "assist-a", "assist-a"]);
  assert.equal(failed.failed, true);
  assert.ok(failed.output.includes(ASSIST.gaveUp));
  assert.doesNotMatch(failed.output, /Starting/);
  assert.equal(parentChat.usage.tokens, 0);
  assert.ok(parentChat.usage.assistTokens > 0);
  const partial = await scriptedChild(async (req) => {
    req.onText("A partial answer");
    throw new Error("stream broke");
  });
  assert.equal(partial.failed, true);
  assert.match(partial.output, /stream broke/);
  assert.doesNotMatch(partial.output, /A partial answer/);
});

test("a rejected pending-change save cancels siblings and the child's remaining edits before another request", { timeout: 5000 }, async () => {
  const pool = new SubagentPool(), pathLock = new PathLock();
  const release = Promise.withResolvers(), queued = Promise.withResolvers();
  const held = pathLock.withPaths([path.join(ROOT, "b")], () => release.promise);
  const acquire = pathLock.withPaths.bind(pathLock);
  pathLock.withPaths = (paths, fn, signal) => {
    const p = acquire(paths, fn, signal);
    if (paths[0].endsWith("b")) queued.resolve();
    return p;
  };
  const writes = [], requests = [], errors = [];
  const baseTools = makeFakeTools({ run: async (_name, args, ctx) => {
    await queued.promise;
    const change = { path: args.path };
    writes.push(args.path);
    await ctx.onChange(change);
    return { output: "ok", summary: "saved", change };
  } });
  let failed = false, saved;
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const settings = () => ({ model: "model-a", maxRounds: 3, compactAt: 100000 });
  const shared = { systemPrompt: async () => "test", needsApproval: () => null };
  const engine = new Engine({ settings, onEvent: e => { if (e.type === "error") errors.push(e.message); },
    client: { reply: async () => ({ content: "", calls: ["a", "b"].map(id => ({ id, name: "delegate",
      arguments: JSON.stringify({ role: id, task: id, mode: "edit", paths: [id] }) })) }) },
    host: { ...shared, save: async c => {
      if (!failed && c.messages.some(m => m.meta?.pendingChanges)) { failed = true; throw new Error("busy"); }
      saved = structuredClone(c);
    }, runTool: async (_name, args, ctx) => runSubagent({
      args, pool, pathLock, parentChat: chat, parentSignal: ctx.signal, onChange: ctx.onChange, baseTools,
      toolModel: "model-a", newChat: () => Engine.newChat(),
      createEngine: ({ subTools, onEvent }) => new Engine({
        onEvent, settings: () => ({ ...settings(), isSubagent: true }), host: { ...shared, save: async () => {}, runTool: subTools.run },
        client: { reply: async () => {
          requests.push(args.role);
          return { content: "", calls: [1, 2].map(n => ({ id: "w" + n, name: "write_file",
            arguments: JSON.stringify({ path: args.role, content: String(n) }) })) };
        } },
      })
    }) }
  });
  try { await engine.ask(chat, "Change"); } finally { release.resolve(); await held; }
  assert.deepEqual(writes, ["a"]);
  assert.deepEqual(requests.sort(), ["a", "b"]);
  assert.equal(failed, true);
  assert.match(errors.join(" "), /recovery record/);
  const results = saved.messages.filter(m => m.role === "tool");
  assert.equal(results.length, 2);
  assert.equal(results[0].meta.changes.length, 1);
  assert.equal(results[1].meta.changes, undefined);
});

test("metadata saves preserve running calls and only an abandoned snapshot gets inspect-first recovery", async () => {
  const fs = require("node:fs");
  const { ChatStore } = require("../src/store.js");
  for (const delegated of [false, true]) {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "batch-"));
    const owner = new ChatStore(dir), reader = new ChatStore(dir);
    const chat = Engine.newChat();
    chat.titleSource = "user";
    const first = Promise.withResolvers(), second = Promise.withResolvers(), release = Promise.withResolvers();
    let next, resumed;
    const settings = () => ({ model: "model-a", maxRounds: 3, compactAt: 100000 });
    const host = { systemPrompt: async () => "test", needsApproval: () => null, save: c => owner.save(c) };
    const reply = async req => {
      if (req.messages.at(-1).role === "tool") {
        next = req.messages;
        return { content: "done", calls: [] };
      }
      return { content: "", calls: ["a", "b"].map(id => ({ id, name: delegated ? "delegate" : "write_file",
        arguments: JSON.stringify(delegated ? { role: id, task: id, paths: [id], mode: "edit" } : { path: id, content: id }) })) };
    };
    const engine = new Engine({ settings, onEvent() {}, client: { reply }, host: { ...host,
      runTool: async (_name, args, ctx) => {
        const id = args.role || args.path;
        // A provider has changed bytes, but has yet to resolve its operation.
        fs.writeFileSync(path.join(dir, id), "edited");
        if (id === "a" && delegated) await release.promise;
        const change = { path: id, backup: id + ".bak" };
        await ctx.onChange(change);
        if (id === (delegated ? "b" : "a")) { first.resolve(); await second.promise; }
        if (!delegated && id === "b") {
          const mid = reader.load(chat.id);
          assert.equal(mid.messages.find(m => m.role === "assistant").meta.pendingChanges[1][0].backup, "b.bak");
        }
        return { output: "ok", summary: "saved", ...(delegated ? { changes: [change] } : { change }) };
      }
    } });
    const running = engine.ask(chat, "change");
    try {
      await first.promise;
      const live = reader.load(chat.id);
      assert.equal(live.messages.filter(m => m.role === "tool").length, 0);
      await assert.rejects(new Engine({ settings, host, onEvent() {}, client: { reply } }).resume(live), /another window/i);
      live.pinned = true;
      await reader.save(live);
      chat.archived = true;
      await owner.save(chat);
      if (delegated) {
        const abandoned = new ChatStore(dir);
        abandoned.batchAlive = () => false;
        const recovered = abandoned.load(chat.id);
        const rows = recovered.messages.filter(m => m.role === "tool");
        assert.equal(rows[0].content, TEXTS.unknownOutcome);
        assert.equal(rows[1].meta.changes[0].backup, "b.bak");
        const recovery = new Engine({ settings, onEvent() {}, host: { ...host, save: async () => {} },
          client: { reply: async req => { resumed = req.messages; return { content: "done", calls: [] }; } } });
        await recovery.resume(recovered);
        assert.ok(!JSON.stringify(resumed).includes(TEXTS.resumeStopped));
        assert.deepEqual(resumed.filter(m => m.role === "tool").map(m => m.tool_call_id), ["a", "b"]);
      }
      second.resolve();
      release.resolve();
      await running;
      const final = new ChatStore(dir).read(chat.id);
      assert.ok(final.pinned && final.archived);
      assert.equal(fs.readdirSync(path.join(dir, "chats")).filter(s => s.endsWith(".json")).length, 1);
      for (const list of [next, final.messages]) assert.deepEqual(list.filter(m => m.role === "tool").map(m => m.tool_call_id), ["a", "b"]);
    } finally {
      release.resolve(); second.resolve(); await running;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a filtered reply never promotes partial prose on either worker lane", async () => {
  for (const assist of [false, true]) {
    const result = await scriptedChild(() => {}, {
      args: { role: "Scout", task: "Check" }, assistModel: assist ? "assist-a" : "",
      createEngine: ({ onEvent }) => new Engine({
        client: { reply: async () => ({ content: "Filtered partial prose", calls: [], finishReason: "content_filter" }) },
        host: { save: async () => {}, systemPrompt: async () => "test", assistContext: async () => ({ workspace: ROOT }) },
        settings: () => ({ model: "model-a", assistModels: ["assist-a"], isSubagent: true, readOnly: true, compactAt: 100000, maxRounds: 2 }),
        onEvent,
      }),
    });
    assert.equal(result.failed, true);
    assert.match(result.output, /Incomplete: A content filter/);
    assert.doesNotMatch(result.output, /Filtered partial prose/);
  }
});

test("an expiring queue grant costs no request and releases its slot, and a cancelled path wait returns Stopped", async () => {
  const pool = new SubagentPool({ toolLimit: 1 });
  const realNow = Date.now, clock = realNow();
  const release = await pool.acquire("tool");
  try {
    Date.now = () => clock;
    const queued = scriptedChild(() => assert.fail(), { pool, timeoutMs: 1000, createEngine: () => assert.fail() });
    Date.now = () => clock + 960;
    release();
    const expired = await queued;
    assert.equal(expired.failed, true);
    assert.match(expired.summary, /queue timed out/);
    assert.equal(expired.workerTokens, 0);
    assert.equal(pool.tool.active, 0);
  } finally { Date.now = realNow; }
  const pathLock = new PathLock(), gate = Promise.withResolvers(), cancel = new AbortController();
  const held = pathLock.withPaths([ROOT], () => gate.promise);
  const child = createSubagentTools(makeFakeTools(), { mode: "edit", normalizedScope: [ROOT.toLowerCase()], pathLock });
  const work = child.run("write_file", { path: "a" }, { signal: cancel.signal });
  cancel.abort();
  const refused = await work;
  gate.resolve(); await held;
  assert.equal(refused.output, TEXTS.notRunStopped);
  assert.equal(scopesOverlap(null, ["a"]), true);
});

test("a short first result admits the next scout and all launched calls keep ignored-argument feedback", async () => {
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers());
  const launched = [];
  let n = 0;
  const engine = new Engine({
    settings: () => ({ model: "model-a", maxRounds: 3, compactAt: 100000 }), onEvent() {},
    client: { reply: async () => n++ ? { content: "done", calls: [] } : {
      content: "", usage: { prompt_tokens: 50000 }, calls: gates.map((_g, i) => ({ id: "c" + i,
        name: "delegate", arguments: JSON.stringify({ role: String(i), task: "Read " + i, deep: true }) }))
    } },
    host: { systemPrompt: async () => "test", save: async () => {}, needsApproval: () => null,
      runTool: async (_name, args) => {
        const index = Number(args.role);
        launched.push(index);
        await gates[index].promise;
        return { output: "ok", summary: args.role };
      } }
  });
  const work = engine.ask(chat, "Check");
  try {
    await new Promise(r => setImmediate(r));
    assert.deepEqual(launched, [0, 1, 2]);
    gates[0].resolve();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(launched, [0, 1, 2, 3]);
  } finally {
    for (const gate of gates) gate.resolve();
    await work;
  }
  const results = chat.messages.filter(m => m.role === "tool");
  assert.equal(results.length, gates.length);
  for (const result of results) assert.match(result.content, /deep/);
});

test("bounded worker evidence gives late failures and clipped results priority over complete reads", async () => {
  const result = await scriptedChild(() => {}, {
    createEngine: () => ({ ask: async chat => {
      for (let i = 0; i < 26; i++) chat.messages.push({ role: "tool", meta: { name: "read_file", summary: "ok" } });
      chat.messages.push({ role: "tool", meta: { name: "symbols", observed: { clipped: true } } });
      chat.messages.push({ role: "tool", meta: { name: "problems", failed: true } });
      chat.messages.push({ role: "assistant", content: "Checked." });
    } }),
  });
  assert.equal(result.failed, true);
  assert.match(result.output, /problems failed/);
  assert.match(result.output, /symbols.*clipped/);
  assert.match(result.output, /4 results omitted/);
  assert.ok(result.output.length <= MAX_REPORT_CHARS);
});

test("omitting routine observation rows does not turn a complete worker into partial evidence", async () => {
  const result = await scriptedChild(() => {}, {
    createEngine: () => ({ ask: async chat => {
      for (let i = 0; i < 26; i++) chat.messages.push({ role: "tool", meta: { name: "read_file", summary: "ok" } });
      chat.messages.push({ role: "assistant", content: "Checked." });
    } }),
  });
  assert.equal(result.failed, false);
  assert.equal(result.partial, false);
  assert.match(result.output, /2 results omitted/);
});

test("A worker waiting for a slot yields to a queued user message", async () => {
  const pool = new SubagentPool({ toolLimit: 1 });
  const release = await pool.acquire("tool");
  let queued = false;
  const pending = scriptedChild(() => assert.fail(), { pool, mayStart: () => !queued, createEngine: () => assert.fail() });
  queued = true;
  release();
  const result = await pending;
  assert.ok(result.failed);
  assert.equal(result.output, SUBAGENT.queued);
  assert.equal(result.workerTokens, 0);
  assert.equal(pool.tool.active, 0);
});

for (const finishReason of ["max_tokens", "truncated", "error", "safety"]) {
  test("An interrupted worker report is not complete: " + finishReason, async () => {
    const result = await scriptedChild(async () => ({
      content: "Looks complete", finishReason, calls: [], usage: { prompt_tokens: 55, completion_tokens: 12, total_tokens: 67 },
    }));
    assert.equal(result.failed, true);
    assert.equal(result.workerTokens, 67);
  });
}

for (const finishReason of ["length", "max_tokens", "max_output_tokens", "error", "safety", "truncated", "end_turn", "eos_token"]) {
  test("A scout on either lane needs a complete answer, " + finishReason, async () => {
    for (const assist of [false, true]) {
      let replies = 0;
      const result = await scriptedChild(() => {}, {
        args: { role: "Scout", task: "Check" }, assistModel: assist ? "assist-a" : "",
        createEngine: ({ onEvent }) => new Engine({
          client: { reply: async () => {
            replies++;
            return { content: "Finding from this job", calls: [], finishReason };
          } },
          host: { save: async () => {}, systemPrompt: async () => "test", assistContext: async () => ({ workspace: ROOT }) },
          settings: () => ({ model: "model-a", assistModels: ["assist-a"], isSubagent: true, readOnly: true, compactAt: 100000, maxRounds: 2 }),
          onEvent,
        }),
      });
      assert.equal(replies, 1);
      assert.equal(!!result.failed, !["end_turn", "eos_token"].includes(finishReason));
    }
  });
}

for (const finishReason of ["stop", "length", "max_output_tokens", "content_filter", "safety", "error"]) {
  test("Assist checks the end of a reply before acting on a write block, " + finishReason, async () => {
    const chat = Object.assign(Engine.newChat(), { titleSource: "user" });
    let runs = 0, replies = 0;
    const errors = [];
    const engine = new Engine({
      client: { reply: async () => replies++ ? { content: "Done", calls: [], finishReason: "stop" } : {
        content: 'Saving\n\n' + "\x60\x60\x60tool\n" + '{"tool":"write_file","path":"a.js","content":"ok"}' + "\n\x60\x60\x60", calls: [], finishReason,
      } },
      host: {
        save: async () => {}, assistContext: async () => ({ workspace: ROOT }), needsApproval: () => null,
        runTool: async () => { runs++; return { output: "ok", summary: "ok" }; },
      },
      settings: () => ({ model: "assist-a", assistModels: ["assist-a"], compactAt: 100000, maxRounds: 3 }),
      onEvent: e => { if (e.type === "error") errors.push(e.message); },
    });
    await engine.ask(chat, "Save");
    assert.equal(runs, finishReason === "stop" ? 1 : 0);
    if (finishReason === "stop") assert.deepEqual(errors, []);
    else assert.ok(errors.length || chat.messages.some(m => m.role === "tool" && m.meta?.failed));
  });
}
