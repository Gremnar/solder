// @ts-check
"use strict";
// Vectors that aren't lists of finite numbers of one size are never stored: the run stops with an error you can see,
// what the index had stays, and the tokens the gateway reported are still counted.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const docs = require("../src/docs.js");
const { GatewayClient } = require("../src/gateway.js");
const { disposeWorkers } = require("../src/worker.js");

/** A gateway answering /embeddings with the next body. @param {any[]} bodies */
function gateway(bodies) {
  let seen = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(bodies.shift() ?? {}));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = /** @type {any} */ (server.address());
    resolve({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, seen: () => seen, stop() { server.closeAllConnections(); server.close(); } });
  }));
}

const usage = { prompt_tokens: 42, total_tokens: 42 };
const bad = [
  ["a word among the numbers, not first", [[1, 2, 3], [1, "bad", 3]]],
  ["a null among the numbers", [[1, null, 3], [1, 2, 3]]],
  ["a number too large for 32 bits", [[1, 2, 3], [1, 1e39, 3]]],
  ["mixed sizes", [[1, 2, 3], [1, 2]]],
  ["an empty vector", [[1, 2, 3], []]],
];

for (const [why, vectors] of bad) {
  test(`gateway: embeddings with ${why} are refused, not sent again, and carry the reported tokens`, async () => {
    const gw = /** @type {any} */ (await gateway([{ data: vectors.map((embedding) => ({ embedding })), usage }]));
    try {
      const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 2 });
      await assert.rejects(client.embed({ model: "embed-a", input: ["one", "two"] }), (/** @type {any} */ error) => {
        assert.match(error.message, /embeddings/i);
        assert.equal(error.tokens, 42, "what the gateway said it used");
        assert.equal(error.transient, false);
        return true;
      });
      assert.equal(gw.seen(), 1);
    } finally { gw.stop(); }
  });
}

test("gateway: vectors given back out of order by their index are put in order", async () => {
  const gw = /** @type {any} */ (await gateway([{ data: [{ index: 1, embedding: [4, 5, 6] }, { index: 0, embedding: [1, 2, 3] }], usage }]));
  try {
    const result = await new GatewayClient({ endpoint: gw.endpoint, apiKey: "" }).embed({ model: "embed-a", input: ["one", "two"] });
    assert.deepEqual(result.vectors, [[1, 2, 3], [4, 5, 6]]);
    assert.equal(result.tokens, 42);
  } finally { gw.stop(); }
});

/** A docs folder with two files, and an index over it. */
function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-vectors-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "a.md"), "# Alpha\nsome words about alpha");
  fs.writeFileSync(path.join(folder, "b.md"), "# Beta\nsome words about beta");
  return { folder, index: new docs.DocsIndex(path.join(base, "index", "docs.sqlite")) };
}
const answer = (/** @type {any[]} */ vectors, tokens = 9) => () => Promise.resolve({ vectors, tokens });
const good3 = (/** @type {string[]} */ texts) => Promise.resolve({ vectors: texts.map((_, i) => [1, i + 1, 0.5]), tokens: 9 });

test("index: a batch with a bad vector stores none of it, says why, counts the tokens, and a later good answer fills it", async () => {
  const { folder, index } = setup();
  let spent = 0;
  try {
    await index.refresh([folder], { ms: 20_000, embed: { model: "embed-a", fn: answer([[1, 2, 3], [1, NaN, 3]], 17), spend: (/** @type {number} */ n) => { spent += n; } } });
    assert.deepEqual(index.vectorCount("embed-a"), { passages: 2, embedded: 0 });
    assert.match(index.embedding.error, /embeddings/i);
    assert.equal(spent, 17, "the batch's tokens are still counted");
    assert.equal(index.embedding.tokens, 17);
    await index.refresh([folder], { ms: 20_000, embed: { model: "embed-a", fn: good3 } });
    assert.deepEqual(index.vectorCount("embed-a"), { passages: 2, embedded: 2 });
    assert.equal(index.embedding.error, "");
  } finally { index.close(); disposeWorkers(); }
});

test("index: vectors of another size than the model's stored ones are refused, and the stored ones stay", async () => {
  const { folder, index } = setup();
  try {
    await index.refresh([folder], { ms: 20_000, embed: { model: "embed-a", fn: good3 } });
    assert.deepEqual(index.vectorCount("embed-a"), { passages: 2, embedded: 2 });
    fs.writeFileSync(path.join(folder, "c.md"), "# Gamma\nsome words about gamma");
    await index.refresh([folder], { ms: 20_000, embed: { model: "embed-a", fn: answer([[1, 2]]) } });
    assert.deepEqual(index.vectorCount("embed-a"), { passages: 3, embedded: 2 });
    assert.match(index.embedding.error, /size|numbers/i);
    // Search by meaning still finds what was stored.
    const hits = await index.search("alpha", 10, { vector: [1, 1, 0.5], model: "embed-a", floor: 0.01 });
    assert.ok(hits.length >= 1);
  } finally { index.close(); disposeWorkers(); }
});

test("index: after vectors of another size, nothing more is sent for that model by itself until asked; another model goes on", async () => {
  const { folder, index } = setup();
  let sent = 0, spent = 0;
  /** @param {any} fn */
  const counted = (fn) => (/** @type {string[]} */ texts) => { sent++; return fn(texts); };
  const embed = (/** @type {string} */ model, /** @type {any} */ fn) => ({ model, fn: counted(fn), spend: (/** @type {number} */ n) => { spent += n; } });
  try {
    await index.refresh([folder], { ms: 20_000, embed: embed("embed-a", good3) });
    fs.writeFileSync(path.join(folder, "c.md"), "# Gamma\nsome words about gamma");
    sent = 0;
    spent = 0;
    // The gateway's model now gives two numbers where three are stored.
    const two = (/** @type {string[]} */ texts) => Promise.resolve({ vectors: texts.map(() => [1, 2]), tokens: 5 });
    await index.refresh([folder], { ms: 20_000, embed: embed("embed-a", two) });
    assert.equal(sent, 1);
    assert.equal(spent, 5, "the batch is counted once");
    assert.match(index.embedding.error, /2 numbers each, where this model's stored ones have 3\..*Try again/);
    // Refreshes after it (a file changed, a search's background run) send nothing, and say why still.
    fs.writeFileSync(path.join(folder, "d.md"), "# Delta\nsome words about delta");
    for (let i = 0; i < 2; i++) await index.refresh([folder], { ms: 20_000, embed: embed("embed-a", two) });
    assert.equal(sent, 1, "not sent again");
    assert.equal(spent, 5, "nor paid for again");
    assert.match(index.embedding.error, /Try again/);
    assert.deepEqual(index.vectorCount("embed-a"), { passages: 4, embedded: 2 });
    // Another model is embedded as usual.
    await index.refresh([folder], { ms: 20_000, embed: embed("embed-b", good3) });
    assert.deepEqual(index.vectorCount("embed-b"), { passages: 4, embedded: 4 });
    assert.equal(index.embedding.error, "");
    // Asked for again (Try again in Settings): sent, and a good answer of the stored size fills it.
    index.resized.delete("embed-a");
    await index.refresh([folder], { ms: 20_000, embed: embed("embed-a", good3) });
    assert.deepEqual(index.vectorCount("embed-a"), { passages: 4, embedded: 4 });
    assert.equal(index.embedding.error, "");
    // A batch broken in itself (not one of another size) is tried again by the next refresh, as before.
    fs.writeFileSync(path.join(folder, "e.md"), "# Epsilon\nsome words about epsilon");
    sent = 0;
    await index.refresh([folder], { ms: 20_000, embed: embed("embed-a", answer([[1, NaN, 3]])) });
    await index.refresh([folder], { ms: 20_000, embed: embed("embed-a", answer([[1, NaN, 3]])) });
    assert.equal(sent, 2);
    assert.equal(index.resized.size, 0);
  } finally { index.close(); disposeWorkers(); }
});

test("index: another model's vectors aren't replaced by a bad answer", async () => {
  const { folder, index } = setup();
  try {
    await index.refresh([folder], { ms: 20_000, embed: { model: "embed-old", fn: good3 } });
    await index.refresh([folder], { ms: 20_000, embed: { model: "embed-new", fn: answer([[1, "x", 3], [1, 2, 3]]) } });
    assert.deepEqual(index.vectorCount("embed-old"), { passages: 2, embedded: 2 });
    assert.deepEqual(index.vectorCount("embed-new"), { passages: 2, embedded: 0 });
    assert.ok(index.embedding.error);
  } finally { index.close(); disposeWorkers(); }
});

test("index: a gateway refusal of bad vectors charges its reported tokens once", async () => {
  const { folder, index } = setup();
  let spent = 0;
  const refused = () => Promise.reject(Object.assign(new Error("The embeddings didn't come back as lists of numbers."), { tokens: 23 }));
  try {
    await index.refresh([folder], { ms: 20_000, embed: { model: "embed-a", fn: refused, spend: (/** @type {number} */ n) => { spent += n; } } });
    assert.equal(spent, 23);
    assert.equal(index.embedding.tokens, 23);
    assert.match(index.embedding.error, /lists of numbers/);
  } finally { index.close(); disposeWorkers(); }
});
