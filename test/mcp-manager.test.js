// @ts-check
"use strict";
/**
 * MCP stage 1's manager (plan B1, B3.6, B3.10): with the empty registry stage 1 ships, nothing is offered and nothing
 * can be prepared; with the test-only fake transport, the tickets, the network slot and the decision rules.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { createManager, catalogueOf, MAX_TICKETS, TICKET_MS } = require("../src/mcp.js");
const { decodeWrapper } = require("../src/mcp-json.js");
const { MCP } = require("../src/prompt.js");
const { fakeTransport, gate, settle } = require("./mcp-fake.js");

/** Fake timers: fire by hand. */
function fakeTimers() {
  /** @type {Set<{fn: () => void, ms: number}>} */
  const pending = new Set();
  return {
    pending,
    set: (/** @type {() => void} */ fn, /** @type {number} */ ms) => { const timer = { fn, ms }; pending.add(timer); return timer; },
    clear: (/** @type {any} */ timer) => { pending.delete(timer); },
    fire() { for (const timer of [...pending]) { pending.delete(timer); timer.fn(); } },
  };
}

/** A manager with the fake transport and one permitted profile. @param {any} [script] @param {any} [more] */
function withFake(script = {}, more = {}) {
  const transport = fakeTransport(script);
  let now = 1_000_000;
  const policy = { revision: 1, readAt: now, permits: () => true, refreshed: 0, async refresh() { this.readAt = now; this.refreshed++; } };
  const profiles = [{ id: "s", transport: "fake", generation: 1 }];
  const timers = fakeTimers();
  let n = 0;
  const manager = createManager({ transports: new Map([["fake", transport]]), profiles: { list: () => profiles }, policy,
    clock: () => now, random: (bytes) => Buffer.alloc(bytes, ++n), timers, ...more });
  return { manager, transport, policy, profiles, timers, tick: (/** @type {number} */ ms) => { now += ms; } };
}

const all = () => ({ run: () => true, stop: () => true, steer: () => true, task: () => true, model: () => true, gateway: () => true, context: () => true });
/** @param {string} [tool] @param {any} [args] */
const decoded = (tool = "lookup", args = {}) => /** @type {any} */ (decodeWrapper("mcp_call", JSON.stringify({ server: "s", name: tool, arguments: args }), {}));
/** @param {any} manager @param {string} [chatId] @param {string} [tool] */
const prepare = (manager, chatId = "c1", tool = "lookup") => manager.prepare({ chatId, callId: "x", decoded: decoded(tool), conditions: all() });
/** The run that prepared `card`, with its token. @param {any} card @param {AbortSignal} [signal] */
const owner = (card, signal = new AbortController().signal, marker = async () => {}) => ({ token: card?.token, signal, conditions: all(), saveMarker: marker });

test("manager: with the empty registry nothing is capable, offered, prepared or listed", async () => {
  const manager = createManager();
  assert.equal(manager.capable(), false);
  for (const eligible of [true, false, undefined]) assert.equal(manager.offered({ eligible }), 0);
  assert.deepEqual(manager.prepare({ chatId: "c1", callId: "x", decoded: decoded(), conditions: all() }), { refusal: MCP.unavailable });
  assert.equal(await manager.connect("s"), "unavailable");
  assert.deepEqual(manager.secrets(), []);
  assert.equal(manager.withdraw("all", "stopped"), 0);
  assert.deepEqual(manager.counts(), { tickets: 0, sessions: 0, busy: false });
  manager.dispose();
  // Even a profile the policy allows offers nothing without a transport for it.
  const profiled = createManager({ profiles: { list: () => [{ id: "s", transport: "http" }] }, policy: { revision: 1, readAt: 0, permits: () => true, refresh: async () => {} } });
  assert.equal(profiled.offered({ eligible: true }), 0);
});

test("manager: offered to an eligible chat while a permitted profile uses a registered transport", () => {
  const f = withFake();
  assert.equal(f.manager.capable(), true);
  assert.equal(f.manager.offered({ eligible: true }), 2);
  assert.equal(f.manager.offered({ eligible: false }), 0);
  f.profiles[0].transport = "http";
  assert.equal(f.manager.offered({ eligible: true }), 0, "a transport that isn't registered");
  f.profiles[0].transport = "fake";
  f.policy.permits = () => false;
  assert.equal(f.manager.offered({ eligible: true }), 0, "policy doesn't allow it");
  f.policy.permits = () => { throw new Error("unreadable"); };
  assert.equal(f.manager.offered({ eligible: true }), 0);
});

test("manager: a card needs a connected, permitted server, a listed tool and room; G0 must hold", async () => {
  const f = withFake();
  assert.deepEqual(prepare(f.manager), { refusal: MCP.unknownTool }, "not connected");
  assert.equal(await f.manager.connect("s"), "connected");
  assert.deepEqual(prepare(f.manager, "c1", "other"), { refusal: MCP.unknownTool }, "not in its list");
  const card = /** @type {any} */ (prepare(f.manager));
  assert.match(card.ticketId, /^[0-9a-f]{32}$/);
  assert.match(card.card.id, /^[0-9a-f]{32}$/);
  assert.notEqual(card.card.id, card.ticketId);
  assert.deepEqual({ ...card.card, id: "" }, { id: "", server: "s", name: "", url: "", tool: "lookup", display: "{}", marks: [] }, "the card shows the arguments; server, its name and URL, and tool apart");
  const failing = f.manager.prepare({ chatId: "c1", callId: "y", decoded: decoded(), conditions: { ...all(), steer: () => false } });
  assert.deepEqual(failing, { refusal: MCP.unsent(MCP.reasons.steered) });
  for (let n = 1; n < MAX_TICKETS; n++) assert.ok("ticketId" in prepare(f.manager));
  assert.deepEqual(prepare(f.manager), { refusal: MCP.waiting }, "the 65th");
  f.manager.withdraw({ chatId: "c1" }, "stopped");
  assert.ok("ticketId" in prepare(f.manager), "room again once withdrawn");
});

test("manager: only that card's click, in its chat on screen, decides; a stale or other click is ignored", async () => {
  const f = withFake();
  await f.manager.connect("s");
  const card = /** @type {any} */ (prepare(f.manager));
  assert.equal(f.manager.decide(card.ticketId, "run", { cardId: "stale", chatOnScreen: true }), false);
  assert.equal(f.manager.decide(card.ticketId, "run", { cardId: card.card.id, chatOnScreen: false }), false);
  assert.equal(f.manager.decide(card.ticketId, "always", { cardId: card.card.id, chatOnScreen: true }), false);
  assert.equal(f.manager.decide("nope", "run", { cardId: card.card.id, chatOnScreen: true }), false);
  assert.equal(f.manager.decide(card.ticketId, "run", { cardId: card.card.id, chatOnScreen: true }), true);
  assert.deepEqual(await card.decision, { choice: "run" });
  assert.equal(f.manager.decide(card.ticketId, "skip", { cardId: card.card.id, chatOnScreen: true }), false, "single use");
  const skipped = /** @type {any} */ (prepare(f.manager));
  assert.equal(f.manager.decide(skipped.ticketId, "skip", { cardId: skipped.card.id, chatOnScreen: true }), true);
  assert.deepEqual(await skipped.decision, { choice: "skip" });
  assert.equal(f.manager.counts().tickets, 1, "the skipped one is consumed; the approved one waits for execute");
});

test("manager: an approval expires after an hour, by its timer or at the click", async () => {
  const f = withFake();
  await f.manager.connect("s");
  const card = /** @type {any} */ (prepare(f.manager));
  assert.equal([...f.timers.pending][0].ms, TICKET_MS);
  f.timers.fire();
  assert.deepEqual(await card.decision, { choice: "withdrawn", reason: "expired" });
  assert.equal(f.manager.counts().tickets, 0);
  const late = /** @type {any} */ (prepare(f.manager));
  f.tick(TICKET_MS);
  assert.equal(f.manager.decide(late.ticketId, "run", { cardId: late.card.id, chatOnScreen: true }), false);
  assert.deepEqual(await late.decision, { choice: "withdrawn", reason: "expired" });
});

test("manager: a withdrawal makes a waiting card's decision withdrawn, with its reason; other chats keep theirs", async () => {
  const f = withFake();
  await f.manager.connect("s");
  const mine = /** @type {any} */ (prepare(f.manager, "c1"));
  const other = /** @type {any} */ (prepare(f.manager, "c2"));
  assert.equal(f.manager.withdraw({ chatId: "c1" }, "steered"), 1);
  assert.deepEqual(await mine.decision, { choice: "withdrawn", reason: "steered" });
  assert.equal(f.manager.decide(other.ticketId, "run", { cardId: other.card.id, chatOnScreen: true }), true);
  // Approved, then withdrawn before it ran: unsent with the reason.
  f.manager.withdraw({ server: "s" }, "changed");
  assert.deepEqual(await f.manager.execute(other.ticketId, owner(other)), { state: "unsent", reason: "changed", marked: false, attemptKey: decoded().key });
});

test("manager: an approved call runs through the flow and succeeds", async () => {
  const f = withFake();
  await f.manager.connect("s");
  const card = /** @type {any} */ (prepare(f.manager));
  f.manager.decide(card.ticketId, "run", { cardId: card.card.id, chatOnScreen: true });
  let marked = 0;
  const outcome = await f.manager.execute(card.ticketId, owner(card, undefined, async () => { marked++; }));
  assert.deepEqual(outcome, { state: "done", content: "Found 3 issues.", marked: true, attemptKey: decoded().key });
  assert.equal(marked, 1);
  assert.deepEqual(f.transport.log.map((e) => e.what), ["connect", "list", "list", "call", "write"]);
  assert.equal(f.transport.log.at(-1).body, decoded().body, "the canonical body is what's written");
  assert.deepEqual(f.manager.counts(), { tickets: 0, sessions: 1, busy: false });
  assert.deepEqual(await f.manager.execute(card.ticketId, owner(card)), { state: "unsent", reason: "changed", marked: false, attemptKey: "" }, "single use");
});

test("manager: the slot isn't held while a card waits, and a click while it's busy is unsent", async () => {
  const hold = gate();
  const f = withFake({ waits: [() => hold.promise] });
  await f.manager.connect("s");
  const first = /** @type {any} */ (prepare(f.manager));
  const second = /** @type {any} */ (prepare(f.manager));
  assert.equal(f.manager.counts().busy, false, "two cards waiting, the slot free");
  f.manager.decide(first.ticketId, "run", { cardId: first.card.id, chatOnScreen: true });
  f.manager.decide(second.ticketId, "run", { cardId: second.card.id, chatOnScreen: true });
  const running = f.manager.execute(first.ticketId, owner(first));
  await settle();
  assert.equal(f.manager.counts().busy, true);
  assert.deepEqual(await f.manager.execute(second.ticketId, owner(second)), { state: "unsent", reason: "busy", marked: false, attemptKey: decoded().key });
  assert.equal(await f.manager.connect("s"), "busy", "Connect needs the slot too");
  hold.open();
  assert.equal((await running).state, "done");
  assert.equal(f.manager.counts().busy, false);
});

test("manager: a tool list that changed since the card makes the call unsent", async () => {
  let version = 1;
  const f = withFake({ list: () => ({ tools: [{ name: "lookup", inputSchema: { type: "object", version } }] }) });
  await f.manager.connect("s");
  const card = /** @type {any} */ (prepare(f.manager));
  f.manager.decide(card.ticketId, "run", { cardId: card.card.id, chatOnScreen: true });
  version = 2;
  const outcome = await f.manager.execute(card.ticketId, owner(card));
  assert.deepEqual(outcome, { state: "unsent", reason: "changed", marked: false, attemptKey: decoded().key });
  assert.equal(f.transport.log.some((e) => e.what === "write"), false);
});

test("manager: the policy is read again when older than 30 seconds, and a new revision stops the call", async () => {
  const f = withFake();
  await f.manager.connect("s");
  const fresh = /** @type {any} */ (prepare(f.manager));
  f.manager.decide(fresh.ticketId, "run", { cardId: fresh.card.id, chatOnScreen: true });
  await f.manager.execute(fresh.ticketId, owner(fresh));
  assert.equal(f.policy.refreshed, 0, "read just now");
  const old = /** @type {any} */ (prepare(f.manager));
  f.manager.decide(old.ticketId, "run", { cardId: old.card.id, chatOnScreen: true });
  f.tick(31_000);
  assert.equal((await f.manager.execute(old.ticketId, owner(old))).state, "done");
  assert.equal(f.policy.refreshed, 1, "before the listing; before the marker it's fresh again");
  const changed = /** @type {any} */ (prepare(f.manager));
  f.manager.decide(changed.ticketId, "run", { cardId: changed.card.id, chatOnScreen: true });
  f.policy.revision = 2;
  assert.deepEqual(await f.manager.execute(changed.ticketId, owner(changed)), { state: "unsent", reason: "changed", marked: false, attemptKey: decoded().key });
  // Read more than a minute ago at a guard: fails too.
  f.policy.revision = 1;
  const stale = /** @type {any} */ (prepare(f.manager));
  f.manager.decide(stale.ticketId, "run", { cardId: stale.card.id, chatOnScreen: true });
  f.tick(61_000);
  f.policy.refresh = async () => {}; // the read doesn't land
  assert.equal((await f.manager.execute(stale.ticketId, owner(stale))).reason, "changed");
});

test("manager: Disconnect and the window closing stop a running call without waiting for it", async () => {
  const hold = gate();
  const f = withFake({ waits: [(/** @type {any} */ op) => new Promise((resolve, reject) => { op.signal.addEventListener("abort", () => reject(new Error("aborted"))); hold.promise.then(resolve); })] });
  await f.manager.connect("s");
  const card = /** @type {any} */ (prepare(f.manager));
  f.manager.decide(card.ticketId, "run", { cardId: card.card.id, chatOnScreen: true });
  const running = f.manager.execute(card.ticketId, owner(card));
  await settle();
  f.manager.disconnect("s");
  const outcome = await running;
  assert.equal(outcome.state, "unsent", "stopped before the handoff");
  assert.equal(f.transport.log.some((e) => e.what === "write"), false);
  assert.equal(f.manager.counts().sessions, 0);

  const g = withFake({ answer: (/** @type {any} */ op) => new Promise((_, reject) => op.signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  await g.manager.connect("s");
  const after = /** @type {any} */ (prepare(g.manager));
  g.manager.decide(after.ticketId, "run", { cardId: after.card.id, chatOnScreen: true });
  const sent = g.manager.execute(after.ticketId, owner(after));
  await settle();
  g.manager.dispose();
  assert.equal((await sent).state, "possibly", "stopped after the handoff");
  assert.equal(g.manager.capable(), false);
  assert.deepEqual(prepare(g.manager), { refusal: MCP.unavailable });
});

test("manager: secrets come from the sessions, and the catalogue leaves out tools it can't name", async () => {
  const f = withFake({ secrets: ["tok-1", "", 5] });
  await f.manager.connect("s");
  assert.deepEqual(f.manager.secrets(), ["tok-1"]);
  const listing = catalogueOf({ tools: [{ name: "ok" }, { name: "bad name" }, { name: "" }, null, { name: "ok" }, { name: "a".repeat(129) }] });
  assert.deepEqual([...listing.tools.keys()], ["ok"]);
  assert.equal(catalogueOf({ tools: [{ name: "b" }, { name: "a" }] }).fingerprint, catalogueOf({ tools: [{ name: "a" }, { name: "b" }] }).fingerprint);
  assert.notEqual(catalogueOf({ tools: [{ name: "a", x: 1 }] }).fingerprint, catalogueOf({ tools: [{ name: "a", x: 2 }] }).fingerprint);
});

// ---------------------------------------------------------------- session and connection lifetime (review round 2, finding 3)

const writes = (/** @type {any} */ f) => f.transport.log.filter((/** @type {any} */ e) => e.what === "write").length;
const closes = (/** @type {any} */ f) => f.transport.log.filter((/** @type {any} */ e) => e.what === "close").length;
/** @param {any} f @param {any} card */
const run = (f, card) => f.manager.decide(card.ticketId, "run", { cardId: card.card.id, chatOnScreen: true });

test("manager: a profile replaced after Connect (a new generation or identity) serves no card and no call; name and history aren't identity", async () => {
  const before = withFake();
  await before.manager.connect("s");
  before.profiles[0] = { ...before.profiles[0], generation: 2 };
  assert.deepEqual(prepare(before.manager), { refusal: MCP.unsent(MCP.reasons.changed) }, "replaced before prepare");
  assert.equal(writes(before), 0);

  const during = withFake();
  await during.manager.connect("s");
  const card = /** @type {any} */ (prepare(during.manager));
  during.profiles[0] = { ...during.profiles[0], url: "https://other.example.invalid/mcp" };
  assert.equal(run(during, card), false, "a click on a card whose profile changed decides nothing");
  assert.deepEqual(await card.decision, { choice: "withdrawn", reason: "changed" });
  assert.equal(during.manager.counts().tickets, 0);

  const history = withFake();
  await history.manager.connect("s");
  const kept = /** @type {any} */ (prepare(history.manager));
  history.profiles[0] = { ...history.profiles[0], name: "Renamed", history: { lastConnected: 5, addresses: ["192.0.2.1"] } };
  assert.equal(run(history, kept), true);
  assert.equal((await history.manager.execute(kept.ticketId, owner(kept))).state, "done", "another window updating history isn't an authority change");
});

test("manager: a session whose generation changes in place, before or after the card, serves nothing", async () => {
  /** @type {any} */
  let session;
  const f = withFake();
  const connect = f.transport.connect;
  f.transport.connect = async (/** @type {any[]} */ ...args) => (session = await connect(...args));
  await f.manager.connect("s");
  const card = /** @type {any} */ (prepare(f.manager));
  run(f, card);
  session.generation++;
  assert.deepEqual(await f.manager.execute(card.ticketId, owner(card)), { state: "unsent", reason: "changed", marked: false, attemptKey: decoded().key });
  assert.deepEqual(prepare(f.manager), { refusal: MCP.unsent(MCP.reasons.changed) }, "and no new card on it");
  assert.equal(writes(f), 0);
});

test("manager: a reconnect retires the old session's cards at once and closes it, even when it returns the same generation", async () => {
  for (const same of [false, true]) {
    const f = withFake();
    if (same) { const connect = f.transport.connect; f.transport.connect = async (/** @type {any[]} */ ...args) => ({ ...(await connect(...args)), generation: 1 }); }
    await f.manager.connect("s");
    const waiting = /** @type {any} */ (prepare(f.manager));
    const approved = /** @type {any} */ (prepare(f.manager));
    run(f, approved);
    assert.equal(await f.manager.connect("s"), "connected");
    assert.deepEqual(await waiting.decision, { choice: "withdrawn", reason: "changed" }, `same ${same}: resolved, not left until answered`);
    assert.equal(f.manager.counts().tickets, 0);
    assert.equal(closes(f), 1, "the replaced session is closed");
    assert.deepEqual(await f.manager.execute(approved.ticketId, owner(approved)), { state: "unsent", reason: "changed", marked: false, attemptKey: decoded().key });
    assert.equal(writes(f), 0);
  }
});

test("manager: Disconnect or the window closing while Connect is pending installs nothing and closes what it opened", async () => {
  for (const how of ["disconnect", "dispose"]) {
    /** @type {any} */
    let f;
    const hold = gate();
    /** Whether the pending Connect's own signal was aborted at once, not only refused when it returned. */
    let abortedAtOnce = false;
    f = withFake({ connect: async (/** @type {any} */ op) => {
      if (how === "disconnect") f.manager.disconnect("s"); else f.manager.dispose();
      abortedAtOnce = op.signal.aborted;
      await hold.promise;
    } });
    const connecting = f.manager.connect("s");
    hold.open();
    assert.equal(await connecting, "stopped", how);
    assert.equal(abortedAtOnce, true, `${how}: the pending Connect is aborted at once`);
    assert.deepEqual(f.manager.counts(), { tickets: 0, sessions: 0, busy: false }, how);
    assert.equal(closes(f), 1, `${how}: the session it opened is closed`);
  }
  // Disconnect of another server leaves the pending Connect alone.
  /** @type {any} */
  let g;
  g = withFake({ connect: async () => { g.manager.disconnect("other"); } });
  assert.equal(await g.manager.connect("s"), "connected");
});

test("manager: Disconnect aborts a pending Connect for its server through the slot", async () => {
  /** @type {AbortSignal | null} */
  let seen = null;
  const hold = gate();
  const f = withFake({ connect: async (/** @type {any} */ op) => { seen = op.signal; await hold.promise; } });
  const connecting = f.manager.connect("s");
  await settle();
  assert.equal(f.manager.counts().busy, true);
  f.manager.disconnect("s");
  assert.equal(/** @type {any} */ (seen)?.aborted, true, "the Connect's signal is aborted at once");
  hold.open();
  assert.equal(await connecting, "stopped");
  assert.equal(f.manager.counts().busy, false);
});

test("manager: a first listing that fails after Connect closes the session; so does a profile replaced while connecting", async () => {
  const f = withFake({ list: async () => { throw new Error("failed"); } });
  assert.equal(await f.manager.connect("s"), "failed");
  assert.equal(closes(f), 1);
  assert.equal(f.manager.counts().sessions, 0);

  /** @type {any} */
  let g;
  g = withFake({ connect: async () => { g.profiles[0] = { ...g.profiles[0], generation: 2 }; } });
  assert.equal(await g.manager.connect("s"), "stopped", "connected for a profile that's no longer the one listed");
  assert.equal(closes(g), 1);
  assert.equal(g.manager.counts().sessions, 0);
});

test("manager: a policy or profile change retires waiting cards when it happens, through their onChange or revalidate", async () => {
  /** @type {(() => void)[]} */
  const listeners = [];
  const f = withFake({}, {});
  const policy = { revision: 1, readAt: 1_000_000, permits: () => true, async refresh() {}, onChange: (/** @type {() => void} */ fn) => { listeners.push(fn); } };
  const profiles = [{ id: "s", transport: "fake", generation: 1 }];
  const manager = createManager({ transports: new Map([["fake", f.transport]]), profiles: { list: () => profiles, onChange: (/** @type {() => void} */ fn) => { listeners.push(fn); } },
    policy, clock: () => 1_000_000, timers: fakeTimers() });
  assert.equal(listeners.length, 2, "one for the policy, one for the profiles");
  await manager.connect("s");
  const card = /** @type {any} */ (manager.prepare({ chatId: "c1", callId: "x", decoded: decoded(), conditions: all() }));
  policy.revision = 2;
  for (const fn of listeners) fn();
  assert.deepEqual(await card.decision, { choice: "withdrawn", reason: "changed" });
  policy.revision = 1;
  const other = /** @type {any} */ (manager.prepare({ chatId: "c1", callId: "x", decoded: decoded(), conditions: all() }));
  assert.equal(manager.revalidate(), 0, "nothing changed: nothing retired");
  policy.permits = () => false;
  assert.equal(manager.revalidate(), 1);
  assert.deepEqual(await other.decision, { choice: "withdrawn", reason: "changed" });
});

test("manager: only the owner that prepared a ticket runs it; a caller with the ticket's ID alone, or another token, is refused and the ticket stays its owner's (security review S4)", async () => {
  const f = withFake();
  await f.manager.connect("s");
  const card = /** @type {any} */ (prepare(f.manager));
  const other = /** @type {any} */ (prepare(f.manager));
  run(f, card);
  assert.equal(typeof card.token, "object");
  assert.notEqual(card.token, other.token);
  for (const foreign of [{ signal: new AbortController().signal, conditions: all(), saveMarker: async () => {} }, owner(other), owner({ token: {} })]) {
    assert.deepEqual(await f.manager.execute(card.ticketId, foreign), { state: "unsent", reason: "changed", marked: false, attemptKey: "" });
  }
  assert.equal(writes(f), 0);
  assert.equal(f.manager.counts().tickets, 2, "the ticket wasn't consumed");
  assert.equal((await f.manager.execute(card.ticketId, owner(card))).state, "done", "its owner still runs it");
  assert.equal(writes(f), 1);
});

test("manager: a tool list that can't be fingerprinted gets no card (security review S7, its A14)", async () => {
  // A listing JSON can't write (a cycle here; a schema too deep to write, or a BigInt, does the same) has fingerprint
  // "". Two such listings would compare equal at relist even when the tools differ, so no card is offered on one.
  const cyclic = () => { const schema = /** @type {any} */ ({ type: "object" }); schema.self = schema; return { tools: [{ name: "lookup", inputSchema: schema }] }; };
  assert.equal(catalogueOf(cyclic()).fingerprint, "");
  const f = withFake({ list: async () => cyclic() });
  assert.equal(await f.manager.connect("s"), "connected");
  assert.deepEqual(prepare(f.manager), { refusal: MCP.unknownTool });
  assert.equal(f.manager.counts().tickets, 0);
  assert.equal(f.transport.log.filter((/** @type {any} */ entry) => entry.what === "call").length, 0);
});
