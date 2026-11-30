#!/usr/bin/env node
// @ts-check
"use strict";
/**
 * Solder's live test suite: real models, through any OpenAI-compatible endpoint (a local proxy, say), on throwaway
 * workspaces. Each scenario runs N times; the table shows how often it passed and what it cost, beside a baseline.
 *
 *   node live/run.js --model <id> [--endpoint <url>] [--runs 3] [--only a,b] [--skip bugs12] [--parallel 4]
 *                    [--src <a copy of Solder's src>] [--label name] [--baseline label] [--effort low]
 *                    [--tool-models <regex>] [--assist-block <name>]   (the Assist lane: see live/README.md)
 *                    [--cut N] [--break N] [--miss N]   (failures made to happen: see live/README.md)
 *
 * The key comes from SOLDER_LIVE_KEY (or "test"). Results go to live/results/<label>.jsonl (not in git).
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { solder, workspaceHost } = require("./host.js");
const { digitsPng } = require("../test/png.js");
const { SCENARIOS } = require("./scenarios.js");

const argv = process.argv.slice(2);
const opt = (/** @type {string} */ name, /** @type {string} */ fallback = "") => {
  const at = argv.indexOf("--" + name);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
const model = opt("model");
if (!model) { console.error("Give --model <id>."); process.exit(2); }
const endpoint = opt("endpoint", process.env.SOLDER_LIVE_ENDPOINT || "http://127.0.0.1:8789/v1/chat/completions");
const runs = Number(opt("runs", "3"));
const parallel = Number(opt("parallel", "4"));
const src = path.resolve(opt("src", path.join(__dirname, "..", "src")));
const effort = opt("effort", "low");
// The Assist lane: --tool-models is the pattern for Tool models (the model under test is Assist when it doesn't match),
// --assist-block the session block's name (empty: every Assist request carries the conversation over).
const toolModels = opt("tool-models", "");
const assistBlock = opt("assist-block", "");
// --twin: the Assist twin that writes summaries and titles for the model under test (as Solder's panel finds it).
const twinModel = opt("twin", "");
// Faults, on the Assist lane: --cut N stops the task's Nth reply partway (the stream ends with no finish); --break N
// takes a needed argument out of the second request of the Nth reply that holds two or more. What's measured is
// whether the task still gets done, and what it cost.
const cutAt = Number(opt("cut", "0"));
const breakAt = Number(opt("break", "0"));
// --miss N (either lane): the task's Nth edit_file doesn't find its text, as when the file isn't what the model thinks.
const missAt = Number(opt("miss", "0"));
const label = opt("label", `run-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`);
const baseline = opt("baseline");
// --chats: each run's chat is saved beside the results (live/results/<label>.<scenario>.<run>.chat.json), to see what
// was kept, cut or summarised when a run goes wrong.
const saveChats = argv.includes("--chats");
const only = opt("only") ? opt("only").split(",") : null;
const skip = opt("skip") ? opt("skip").split(",") : [];
const resultsDir = path.join(__dirname, "results");
fs.mkdirSync(resultsDir, { recursive: true });
const resultsFile = path.join(resultsDir, `${label}.jsonl`);

const S = solder(src);
const chosen = SCENARIOS.filter((s) => (only ? only.includes(s.name) : true) && !skip.includes(s.name));
if (!chosen.length) { console.error("No scenarios match."); process.exit(2); }

/** A module in the workspace, fresh each time (its own requires too), with some requires stood in for. */
function loader(/** @type {string} */ root) {
  return (/** @type {string} */ rel, /** @type {Record<string, any>} */ mocks = {}) => {
    for (const key of Object.keys(require.cache)) if (key.startsWith(root)) delete require.cache[key];
    const load = /** @type {any} */ (Module)._load;
    /** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any} */ parent, /** @type {any[]} */ ...rest) {
      if (Object.hasOwn(mocks, request) && parent?.filename?.startsWith(root)) return mocks[request];
      return load.call(this, request, parent, ...rest);
    };
    try { return require(path.join(root, rel)); } finally { /** @type {any} */ (Module)._load = load; }
  };
}

/** One run of one scenario. @param {any} scenario @param {number} run */
async function once(scenario, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `solder-live-${scenario.name}-`));
  const write = (/** @type {string} */ p, /** @type {string} */ t) => { const f = path.join(root, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
  scenario.setup(write);
  // A scenario's skills go in a folder beside the workspace (outside it, as a user's would be).
  let skillsFolder = "";
  if (scenario.skills) { // {} gives an empty skills folder: nothing offered, but somewhere to save one
    if (!S.skills) throw new Error("this src has no skills");
    skillsFolder = root + "-skills";
    fs.mkdirSync(skillsFolder, { recursive: true });
    for (const [name, text] of Object.entries(scenario.skills)) fs.writeFileSync(path.join(skillsFolder, name + ".md"), String(text));
  }
  const { ws, host } = workspaceHost(root, S, typeof scenario.hooks === "function" ? scenario.hooks() : (scenario.hooks || {}), skillsFolder, !!scenario.readOnly);
  if (missAt) {
    // The Nth edit misses (said as Solder says it); every other call goes to the scenario's own stand-ins.
    let edits = 0;
    const own = ws.hooks.overrides?.edit_file;
    ws.hooks.overrides = { ...(ws.hooks.overrides || {}), edit_file(/** @type {any} */ args) {
      if (++edits === missAt) throw new S.tools.ToolError(S.prompt.RESULTS.notFound(this.shown(this.full(args.path)), 0, 0, 0, 0));
      return own ? own.call(this, args) : this.tool("edit_file", args);
    } };
  }
  const client = new S.GatewayClient({ endpoint, apiKey: process.env.SOLDER_LIVE_KEY || "test" });
  let requests = 0;
  const reply = client.reply.bind(client);
  // The task's own requests (with tools): not the chat's title, which goes out on its own afterwards.
  /** @type {string[]} */
  const summarisedBy = [];
  let several = 0;
  client.reply = async (/** @type {any} */ req) => {
    if (S.prompt.TEXTS.compactionTranscript && String(req.messages?.at(-1)?.content || "").startsWith(S.prompt.TEXTS.compactionTranscript)) summarisedBy.push(req.model);
    const title = String(req.messages?.at(-1)?.content || "").startsWith("Give a short title");
    if (!title) requests++;
    if (title || !req.assist || (!cutAt && !breakAt)) return reply(req);
    // The reply is taken whole first (nothing shown yet), then the fault is made of it.
    const out = await reply({ ...req, onText: () => {} });
    if (cutAt && requests === cutAt) {
      const half = out.content.slice(0, Math.ceil(out.content.length / 2));
      req.onText?.(half);
      throw Object.assign(new S.GatewayError("The gateway's stream ended before it finished. What came through has been kept.", { transient: true, uncertain: true }), { partial: half });
    }
    const blocks = [...out.content.matchAll(/```tool\s*\n([\s\S]*?)\n```/g)];
    if (breakAt && blocks.length >= 2 && ++several === breakAt) {
      try {
        // A request the engine can't use: every argument it needs but the path is taken out.
        const second = JSON.parse(blocks[1][1]);
        for (const key of ["old_text", "new_text", "content", "to", "from", "query", "glob"]) delete second[key];
        if (second.tool === "read_file" || second.tool === "symbols" || second.tool === "problems") delete second.path;
        out.content = out.content.replace(blocks[1][0], () => "```tool\n" + JSON.stringify(second) + "\n```");
      } catch { /* a request that already can't be read is fault enough */ }
    }
    req.onText?.(out.content);
    return out;
  };
  let failure = "";
  const engine = new S.Engine({ client, host, settings: () => ({ model, effort, compactAt: scenario.compactAt || 100_000, ...(twinModel ? { assistTwinOf: () => twinModel } : {}), maxRounds: scenario.maxRounds || 40, assistMaxRounds: scenario.maxRounds || 60, toolModels, assistSessionBlock: assistBlock,
    readOnly: !!scenario.readOnly, hasDocs: !!scenario.docs }),
    // The engine reports a failed reply as an event, not a throw: a run that ended on one is an error (a 429, say),
    // not a model that got the task wrong.
    onEvent: (/** @type {any} */ event) => { if (event.type === "error") failure = event.message || "error"; } });
  const chat = S.Engine.newChat();
  const started = Date.now();
  let error = "";
  // A scenario's task, then any follow-up messages in the same chat (`then`). Each is a text, or a function of Solder's own
  // texts (a slash command's message, as the panel would send it).
  const texts = [scenario.task, ...(scenario.then || [])].map((/** @type {any} */ item) => typeof item === "function" ? item(S.prompt) : item);
  // A scenario with `resumes` presses Resume (up to that many times) whenever the turn ends paused at the step limit.
  let resumed = 0;
  try {
    for (const [turn, text] of texts.entries()) {
      // Images with this message (scenario.images[turn]: numbers drawn as PNGs), kept and sent as the panel sends them.
      const drawn = (scenario.images?.[turn] || []).map((/** @type {string} */ digits, /** @type {number} */ n) => {
        const kept = S.images.keepImage(root + "-images", digitsPng(digits));
        return { file: kept.file, name: `screenshot-${turn + 1}-${n + 1}.png`, mime: kept.mime, width: kept.width, height: kept.height };
      });
      await engine.ask(chat, text, drawn.length ? { images: drawn, context: drawn.map((i) => S.prompt.CONTEXT.image(i.name, i.width, i.height)).join("\n\n") } : {});
      while (chat.limitHit && resumed < (scenario.resumes || 0)) { resumed++; await engine.resume(chat); }
    }
  } catch (e) { error = /** @type {any} */ (e)?.message || String(e); }
  const answer = [...chat.messages].reverse().find((/** @type {any} */ m) => m.role === "assistant" && (m.content || "").trim())?.content || "";
  let why;
  try {
    why = await scenario.check({ ws, chat, answer, read: (/** @type {string} */ p) => fs.readFileSync(path.join(root, p), "utf8"), load: loader(root), skillsFolder });
  } catch (e) { why = "check failed: " + /** @type {any} */ (e)?.message; }
  if (error || failure) why = "error: " + (error || failure);
  const replies = chat.messages.filter((/** @type {any} */ m) => m.role === "assistant");
  const withCalls = replies.filter((/** @type {any} */ m) => m.tool_calls?.length);
  const plan = /** @type {any} */ (chat).plan;
  const u = /** @type {any} */ (chat.usage || {});
  const row = {
    label, model, scenario: scenario.name, run, ok: !why, why: why || "",
    tokens: chat.usage.tokens + (chat.usage.assistTokens || 0), prompt: u.prompt || 0, cached: u.cached || 0, output: u.output || 0, thinking: u.thinking || 0,
    requests, minutes: +((Date.now() - started) / 60000).toFixed(2),
    calls: ws.calls.length, failed: ws.calls.filter((/** @type {any} */ c) => c.failed).length, edits: ws.edits,
    failedCalls: ws.calls.filter((/** @type {any} */ c) => c.failed).map((/** @type {any} */ c) => `${c.name}(${c.args.path || c.args.glob || c.args.query || c.args.name || ""})`),
    reads: ws.calls.filter((/** @type {any} */ c) => c.name === "read_file").length,
    chatter: withCalls.filter((/** @type {any} */ m) => (m.content || "").trim()).length,
    maxReads: Math.max(0, ...withCalls.map((/** @type {any} */ m) => m.tool_calls.filter((/** @type {any} */ c) => c.function.name === "read_file").length)),
    planned: !!plan, planLeft: plan ? plan.steps.filter((/** @type {any} */ s) => s.state !== "done").length : 0,
    summarisedBy: summarisedBy.length ? summarisedBy : undefined, compacted: !!chat.compaction,
    // First-try edits: how many edit_file calls there were, and how many of them failed.
    editCalls: ws.calls.filter((/** @type {any} */ c) => c.name === "edit_file").length, editFails: ws.calls.filter((/** @type {any} */ c) => c.name === "edit_file" && c.failed).length,
    searches: ws.calls.filter((/** @type {any} */ c) => c.name === "search").length, searchesAround: ws.calls.filter((/** @type {any} */ c) => c.name === "search" && Number(c.args.context_lines) > 0).length,
    editsAll: ws.calls.filter((/** @type {any} */ c) => c.name === "edit_file" && (c.args.replace_all === true || c.args.replace_all === "true")).length,
    // The most calls one reply made, and the most changes among them (how far a model batches).
    maxCalls: Math.max(0, ...withCalls.map((/** @type {any} */ m) => m.tool_calls.length)),
    maxChanges: Math.max(0, ...withCalls.map((/** @type {any} */ m) => m.tool_calls.filter((/** @type {any} */ c) => !S.prompt.READ_ONLY.has(c.function.name)).length)),
    // The Assist lane's recoveries: a request asked for again, a cut-off reply carried on from, later requests said not to have run,
    // a reply that only said what it would do asked for its request.
    // A cut reply is carried on from with a "carry on", or (when requests in it arrived whole) by running those.
    repairs: chat.messages.filter((/** @type {any} */ m) => m.meta?.repair).length, carriedOn: chat.messages.filter((/** @type {any} */ m) => (m.meta?.auto && !m.meta?.nudge)
      || (m.role === "assistant" && m.meta?.incomplete && m.tool_calls?.length)).length,
    nudged: chat.messages.filter((/** @type {any} */ m) => m.meta?.nudge).length,
    unread: chat.messages.filter((/** @type {any} */ m) => m.meta?.unread).length,
    // Reads of lines already read in the same task: still in the chat (avoidable), or after the first was cut.
    rereads: S.repeatReads ? S.repeatReads(chat).again : undefined, rereadsAfterCut: S.repeatReads ? S.repeatReads(chat).afterCut : undefined,
    skillsRead: skillsFolder ? ws.calls.filter((/** @type {any} */ c) => c.name === "read_file" && path.resolve(root, String(c.args.path || "")).startsWith(skillsFolder))
      .map((/** @type {any} */ c) => path.basename(String(c.args.path), ".md")) : undefined,
    answer: answer.replace(/\s+/g, " ").slice(0, 300),
    // What an Assist model really wrote, when a run fails (its tool blocks included).
    raw: why ? chat.messages.filter((/** @type {any} */ m) => m.meta?.raw).slice(-4).map((/** @type {any} */ m) => String(m.meta.raw).slice(0, 700)) : undefined,
  };
  fs.appendFileSync(resultsFile, JSON.stringify(row) + "\n");
  if (saveChats) fs.writeFileSync(path.join(resultsDir, `${label}.${scenario.name}.${run}.chat.json`), JSON.stringify(chat));
  fs.rmSync(root, { recursive: true, force: true });
  if (skillsFolder) fs.rmSync(skillsFolder, { recursive: true, force: true });
  console.log(`${row.ok ? "pass" : "FAIL"}  ${scenario.name.padEnd(18)} #${run}  ${(row.tokens / 1000).toFixed(0).padStart(5)}k tok  ${String(requests).padStart(3)} req` +
    (row.rereads || row.rereadsAfterCut ? `  re-reads ${row.rereads || 0}+${row.rereadsAfterCut || 0}` : "") + (row.editCalls ? `  edits ${row.editCalls - row.editFails}/${row.editCalls}` + (row.editsAll ? ` (${row.editsAll} every place)` : "") : "") + (row.searchesAround ? `  ${row.searchesAround} of ${row.searches} searches with lines around` : "") + (row.reads ? `  ${row.reads} reads` : "") + (row.maxChanges > 1 ? `  ${row.maxChanges} changes in a reply` : "") + (row.repairs ? `  asked again ${row.repairs}` : "") + (row.carriedOn ? `  carried on ${row.carriedOn}` : "") + (row.nudged ? `  asked for a described request ${row.nudged}` : "") + (row.unread ? `  told of unrun requests ${row.unread}` : "") + (row.skillsRead ? `  skills read: ${row.skillsRead.join(",") || "none"}` : "") + (row.why ? `  — ${row.why}` : ""));
  return row;
}

/** The table: per scenario, passes and the means, beside the baseline's. @param {any[]} rows @param {any[]} base */
function table(rows, base) {
  const by = (/** @type {any[]} */ list, /** @type {string} */ name) => list.filter((r) => r.scenario === name);
  const mean = (/** @type {any[]} */ list, /** @type {string} */ key) => list.length ? list.reduce((s, r) => s + r[key], 0) / list.length : NaN;
  const k = (/** @type {number} */ n) => Number.isNaN(n) ? "    -" : (n / 1000).toFixed(0).padStart(5) + "k";
  const lines = [`\n${"scenario".padEnd(18)} ${"pass".padStart(7)} ${"tokens".padStart(7)} ${"req".padStart(5)} ${"fail".padStart(5)} ${"edit✗".padStart(5)}` + (base.length ? `   | base pass  tokens   req` : "")];
  let total = 0;
  for (const scenario of chosen) {
    const mine = by(rows, scenario.name);
    const theirs = by(base, scenario.name);
    total += mine.reduce((s, r) => s + r.tokens, 0);
    lines.push(`${scenario.name.padEnd(18)} ${(mine.filter((r) => r.ok).length + "/" + mine.length).padStart(7)} ${k(mean(mine, "tokens"))} ${mean(mine, "requests").toFixed(1).padStart(5)} ${mean(mine, "failed").toFixed(1).padStart(5)} ${mean(mine, "editFails").toFixed(1).padStart(5)}` +
      (theirs.length ? `   | ${(theirs.filter((r) => r.ok).length + "/" + theirs.length).padStart(9)} ${k(mean(theirs, "tokens"))} ${mean(theirs, "requests").toFixed(1).padStart(5)}` : ""));
  }
  const passed = rows.filter((r) => r.ok).length;
  const prompt = rows.reduce((s, r) => s + (r.prompt || 0), 0);
  const cached = rows.reduce((s, r) => s + (r.cached || 0), 0);
  const output = rows.reduce((s, r) => s + (r.output || 0), 0);
  const thinking = rows.reduce((s, r) => s + (r.thinking || 0), 0);
  const split = prompt || output ? ` (${(prompt / 1e3).toFixed(0)}k in${cached ? `/${(cached / 1e3).toFixed(0)}k cached` : ""}, ${(output / 1e3).toFixed(1)}k out${thinking ? `/${(thinking / 1e3).toFixed(1)}k thinking` : ""})` : "";
  lines.push(`\n${passed}/${rows.length} passed · ${(total / 1e6).toFixed(2)}M tokens${split} · results in ${path.relative(process.cwd(), resultsFile)}`);
  return lines.join("\n");
}

// Code a model wrote can throw later, from a callback, while a check runs it: that's a failed run, not a crashed suite.
process.on("uncaughtException", (error) => { console.log(`(a model's code threw outside its check: ${error && error.message})`); });

(async () => {
  console.log(`Solder live suite · model ${model} · ${chosen.length} scenarios × ${runs} · src ${src} · label ${label}`);
  const jobs = [];
  for (let run = 1; run <= runs; run++) for (const scenario of chosen) jobs.push({ scenario, run });
  // The heavy ones first, so they overlap the rest.
  jobs.sort((a, b) => (b.scenario.heavy ? 1 : 0) - (a.scenario.heavy ? 1 : 0));
  /** @type {any[]} */
  const rows = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      try { rows.push(await once(job.scenario, job.run)); }
      catch (e) { console.log(`FAIL  ${job.scenario.name} #${job.run}  — harness: ${/** @type {any} */ (e)?.message}`); }
    }
  }));
  const baseFile = baseline ? path.join(resultsDir, `${baseline}.jsonl`) : "";
  const base = baseFile && fs.existsSync(baseFile) ? fs.readFileSync(baseFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.model === model) : [];
  console.log(table(rows, base));
})();
