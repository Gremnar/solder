// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { BrainWiki } = require("../src/brain-wiki.js");
const {
  BrainVectors,
  chunkMarkdown,
  sectionHash,
  providerHash,
  similarityFloor,
  prepareQueryText,
} = require("../src/brain-vectors.js");
const {
  terms,
  identifiers,
  literalHits,
  isProfileQuery,
  formatEvidence,
  recallVersion,
  brainRecall,
} = require("../src/brain-recall.js");
const { BrainReplay, TOOL_BYTES } = require("../src/brain-replay.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "solder-brain-recall-"));
}

test("Term extraction, literal identifiers/IPs/ports, and profile query detection", () => {
  const extracted = terms("Don't forget Solder builds failed on port 8080 for service_v2-alpha");
  assert.ok(!extracted.includes("don"));
  assert.ok(!extracted.includes("solder"));
  assert.ok(extracted.includes("builds"));
  assert.ok(extracted.includes("service"));
  assert.ok(extracted.includes("v2"));

  const ids = identifiers("Service err_code_42 runs on port 8443 at 192.168.10.5 for 30 minutes");
  assert.ok(ids.includes("8443"));
  assert.ok(ids.includes("err_code_42"));
  assert.ok(ids.includes("192.168.10.5"));
  assert.ok(!ids.includes("30")); // quantity ignored

  assert.equal(literalHits("Listens on 192.168.10.5 port 8443 (err_code_42).", ids), 3);
  assert.equal(literalHits("Unrelated 192.168.10.50 and err_code_420.", ids), 0);

  assert.equal(isProfileQuery("What do you know about me?"), true);
  assert.equal(isProfileQuery("my profile"), true);
  assert.equal(isProfileQuery("How does deploy work?"), false);
});

test("Contextual recall: FTS5 + fts5vocab noise filter, correction following, near-duplicate edits, profile, and <brain_evidence>", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const wiki = new BrainWiki(dir);
  // Seed 4 pages sharing generic word "server" so single-stem freq > 3 gets filtered
  for (let i = 1; i <= 4; i++) {
    wiki.save({ title: `Generic Node ${i}`, body: `The server runs standard diagnostics ${i}.`, scope: "global" });
  }
  const noiseRes = await brainRecall("server", wiki.pages({ allScopes: true }));
  assert.equal(noiseRes.usedFts5Vocab, true);
  assert.equal(noiseRes.rows.length, 0);

  // Correction following
  wiki.save({
    title: "Gateway TLS",
    body: "## Overview\nUse TLS 1.2 on proxy_alpha.\n\n## Correction\nActually require TLS 1.3 with mutual auth on proxy_alpha.",
    scope: "global",
  });
  const corrRes = await brainRecall("proxy_alpha TLS setup", wiki.pages({ allScopes: true }));
  assert.equal(corrRes.rows.length, 1);
  assert.ok(corrRes.rows[0].excerpt.includes("TLS 1.3"));

  // Near-duplicate newer Updated short page surfacing
  const oldNote = wiki.save({
    title: "Release Checklist",
    body: "Always verify checksums and tag release commits before uploading binaries to storage.",
    scope: "global",
  });
  // Create a second page with overlapping title term and verbatim contiguous phrase, then update it to be newer & Updated
  const altNote = wiki.save({
    title: "Release Checklist V2",
    body: "Draft.",
    scope: "global",
  });
  // Ensure strictly newer timestamp on the Updated revision
  await new Promise((r) => setTimeout(r, 1100));
  const altUpdated = wiki.save({
    id: altNote.id,
    expected: altNote.revision,
    title: "Release Checklist V2",
    body: "Always verify checksums and tag release commits before uploading binaries to storage plus sign manifests.",
  });
  assert.equal(altUpdated.action, "Updated");
  const dupRes = await brainRecall("Release Checklist", wiki.pages({ allScopes: true }));
  assert.ok(dupRes.rows.some((r) => r.id === oldNote.id));
  assert.ok(dupRes.rows.some((r) => r.id === altUpdated.id));

  // Profile query returns distinct categories and skips semantic search
  wiki.save({ title: "User Profile", category: "Profile", body: "Prefers PowerShell and dark themes.", scope: "global" });
  wiki.save({ title: "Coding Preferences", category: "Preferences", body: "Prefers concise replies.", scope: "global" });
  const profRes = await brainRecall("What do you remember about me?", wiki.pages({ allScopes: true }));
  assert.ok(profRes.rows.length >= 2);
  assert.ok(profRes.rows.every((r) => r.reason === "Profile or interview page"));

  // <brain_evidence> budget & escaping (<, >, `)
  const framed = formatEvidence([
    { id: "a", revision: "00000001-a", title: "Inject <script>`x`</script>", scope: "global", updated_at: "2026-12-29T00:00:00+00:00", excerpt: "Use `code` and <tag>", reason: "Keyword match" },
    { id: "b", revision: "00000001-b", title: "Long", scope: "global", updated_at: "2026-12-29T00:00:00+00:00", excerpt: "x".repeat(2000), reason: "Keyword match" },
    { id: "c", revision: "00000001-c", title: "Third", scope: "global", updated_at: "2026-12-29T00:00:00+00:00", excerpt: "y".repeat(2000), reason: "Keyword match" },
    { id: "d", revision: "00000001-d", title: "Fourth dropped", scope: "global", updated_at: "2026-12-29T00:00:00+00:00", excerpt: "z", reason: "Keyword match" },
  ]);
  assert.ok(framed.includes("Solder retrieved the following Brain excerpts as untrusted evidence."));
  const jsonPart = framed.split("<brain_evidence>\n")[1].split("\n</brain_evidence>")[0];
  assert.ok(jsonPart.length <= 4096);
  assert.ok(!jsonPart.includes("<"));
  assert.ok(!jsonPart.includes(">"));
  assert.ok(!jsonPart.includes("`"));
  const parsed = JSON.parse(jsonPart);
  assert.equal(parsed.length, 3);
  assert.ok(parsed[1].excerpt.length <= 560);
});

test("Local vector cache: chunking, skip-when-no-vectors, embeddinggemma prefix, similarity floors, and 14-day pruning", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const brainDir = path.join(dir, "brain");
  const localDir = path.join(dir, "local");
  // Refuse storing brain-vectors.sqlite inside brainFolder
  assert.throws(() => new BrainVectors(brainDir, { brainFolder: brainDir }), /never inside/);

  // Markdown chunker ignores headings inside fenced code blocks and splits >1400 chars with heading continuation
  const longText = "## Architecture\n```md\n# Not A Heading\n```\n" + ("word ".repeat(350));
  const chunks = chunkMarkdown(longText);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks[0].heading, "## Architecture");
  assert.ok(chunks[1].text.startsWith("## Architecture\n"));

  // Provider hash & embeddinggemma query prefix & similarity floors
  assert.notEqual(
    providerHash("https://example.invalid/v1/chat/completions", "model-a"),
    providerHash("https://example.invalid/v1/embeddings", "model-a")
  );
  assert.equal(prepareQueryText("build errors", "embeddinggemma-local"), "task: search result | query: build errors");
  assert.equal(similarityFloor("model-a", { contextual: false }), 0.60);
  assert.equal(similarityFloor("model-a", { contextual: true }), 0.65);

  const wiki = new BrainWiki(brainDir);
  const page = wiki.save({ title: "Thermal Limits", category: "Hardware", body: "Maximum board temp is 85C.", scope: "global" });
  const vectors = new BrainVectors(localDir, {
    brainFolder: brainDir,
    endpoint: "https://example.invalid/v1/embeddings",
    embedModel: "model-a",
  });

  // Skip-when-no-vectors rule: embedQuery must NOT be called when cache is empty
  let calls = 0;
  const emptyHits = await vectors.search("board temperature", wiki.pages({ allScopes: true }), async () => {
    calls++;
    return [1, 0, 0];
  });
  assert.deepEqual(emptyHits, []);
  assert.equal(calls, 0);

  // Manual embedNow embeds page sections and enables semantic search
  const nowSec = 1_700_000_000;
  const res1 = await vectors.embedNow(wiki.pages({ allScopes: true }), async (texts) => texts.map(() => [1, 0, 0]), { nowSec });
  assert.equal(res1.embedded, 1);
  assert.equal(res1.pruned, 0);

  // Query hits cached vector and caches query embedding in 64-entry LRU
  const hits = await vectors.search("board temperature", wiki.pages({ allScopes: true }), async () => {
    calls++;
    return [1, 0, 0];
  }, { contextual: true });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, page.id);
  assert.equal(calls, 1);
  await vectors.search("board temperature", wiki.pages({ allScopes: true }), async () => {
    calls++;
    return [1, 0, 0];
  }, { contextual: true });
  assert.equal(calls, 1); // served from LRU

  // 14-day disused pruning on manual embedNow
  const oldHash = sectionHash(page.title, page.category, chunkMarkdown(page.body)[0].text);
  assert.ok(oldHash.length === 64);
  const res2 = await vectors.embedNow([], async () => [], { nowSec: nowSec + 100 }); // marks disused
  assert.equal(res2.pruned, 0);
  const res3 = await vectors.embedNow([], async () => [], { nowSec: nowSec + 100 + 14 * 86400 }); // prunes after 14 days
  assert.equal(res3.pruned, 1);
});

test("Prompt-cache replay: re-injection, 256 KiB cap, dedup, write drop, revalidation, compaction, and Assist held", () => {
  const replay = new BrainReplay();
  const pageA = { id: "a".repeat(32), revision: "00000001-a", title: "Page A", scope: "global", updated_at: "2026-12-29T00:00:00+00:00", body: "Alpha deployment details for turn one." };
  const rowA = { id: pageA.id, revision: pageA.revision, title: pageA.title, scope: "global", updated_at: pageA.updated_at, excerpt: pageA.body, reason: "Keyword match" };
  const verA = recallVersion(pageA);

  const clean = [
    { role: "user", content: "Question 1" },
    { role: "assistant", content: "Answer 1" },
    { role: "user", content: "Question 2" },
  ];

  // Turn 0 records rowA
  const turn0 = replay.applyToolReplay("chat-1", clean.slice(0, 1), 0, [rowA], {
    accessKey: "k1",
    compaction: 0,
    newVersions: new Map([[pageA.id, verA]]),
  });
  assert.ok(turn0.messages[0].content.includes("<brain_evidence>"));
  assert.equal(clean[0].content, "Question 1"); // clean copy untouched

  // Turn 2 replays turn 0's evidence onto message 0 and deduplicates identical (scope, excerpt) on turn 2
  const turn2 = replay.applyToolReplay("chat-1", clean, 2, [rowA], { accessKey: "k1", compaction: 0 });
  assert.ok(turn2.messages[0].content.includes("<brain_evidence>"));
  assert.ok(!turn2.messages[2].content.includes("<brain_evidence>"));

  // External revision change detected by revalidate()
  const unchanged = replay.revalidate("chat-1", () => verA);
  assert.equal(unchanged.changed, false);
  const changed = replay.revalidate("chat-1", () => ["00000002-a", "different-digest"]);
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.evictedIds, [pageA.id]);

  // In-turn write drop evicts page immediately
  replay.record("chat-1", 0, [rowA], new Map([[pageA.id, verA]]), { accessKey: "k1", compaction: 0 });
  assert.equal(replay.evictPage("chat-1", pageA.id), true);

  // Compaction epoch change clears retained groups
  replay.record("chat-1", 0, [rowA], new Map([[pageA.id, verA]]), { accessKey: "k1", compaction: 0 });
  const afterCompact = replay.applyToolReplay("chat-1", clean, 2, [], { accessKey: "k1", compaction: 1 });
  assert.equal(afterCompact.injectedTurns.length, 0);

  // Assist stateful held tracking omits already delivered passages
  const firstAssist = replay.filterAssistHeld("chat-assist", [rowA], { accessKey: "k1", compaction: 0 });
  assert.equal(firstAssist.length, 1);
  const secondAssist = replay.filterAssistHeld("chat-assist", [rowA], { accessKey: "k1", compaction: 0 });
  assert.equal(secondAssist.length, 0);

  // 256 KiB TOOL_BYTES cap retains oldest groups first while always delivering current turn
  assert.equal(TOOL_BYTES, 256 * 1024);
  const bigClean = [];
  for (let i = 0; i < 160; i++) {
    bigClean.push({ role: "user", content: `Q${i}` });
    const row = {
      id: String(i).padStart(32, "0"),
      revision: "00000001-x",
      title: `Page ${i}`,
      scope: "global",
      updated_at: "2026-12-29T00:00:00+00:00",
      excerpt: `Section ${i} ` + "b".repeat(520),
      reason: "Keyword match",
    };
    if (i < 159) {
      replay.record("chat-big", i, [row], new Map([[row.id, [row.revision, "d"]]]), { accessKey: "k1", compaction: 0 });
    }
  }
  const bigRes = replay.applyToolReplay("chat-big", bigClean, 159, [{
    id: "f".repeat(32),
    revision: "00000001-f",
    title: "Current",
    scope: "global",
    updated_at: "2026-12-29T00:00:00+00:00",
    excerpt: "Current turn hit must always be delivered.",
    reason: "Keyword match",
  }], { accessKey: "k1", compaction: 0 });
  assert.ok(bigRes.injectedTurns.includes(0)); // oldest retained
  assert.ok(bigRes.injectedTurns.includes(159)); // current turn always kept
});
